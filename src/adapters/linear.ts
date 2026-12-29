import { Ticket } from '../types/rca.js';
import { TicketTracker } from './types.js';

export class LinearTicketTracker implements TicketTracker {
  constructor(
    private readonly apiKey: string,
    private readonly teamKey: string,
    private readonly endpoint: string = 'https://api.linear.app/graphql',
  ) {}

  private async gql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const res = await fetch(this.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: this.apiKey,
      },
      body: JSON.stringify({ query, variables }),
    });
    if (!res.ok) {
      throw new Error(`Linear API HTTP ${res.status}: ${await res.text()}`);
    }
    const body = (await res.json()) as { data?: T; errors?: Array<{ message: string }> };
    if (body.errors?.length) {
      throw new Error(`Linear GraphQL error: ${body.errors.map((e) => e.message).join('; ')}`);
    }
    if (!body.data) {
      throw new Error('Linear GraphQL response missing data');
    }
    return body.data;
  }

  async getTicket(ticketId: string): Promise<Ticket | null> {
    const query = `
      query GetIssue($id: String!) {
        issue(id: $id) {
          identifier
          title
          description
          createdAt
          updatedAt
          completedAt
          state { name }
          labels { nodes { name } }
          comments { nodes { id body createdAt user { name } } }
          attachments { nodes { url title metadata } }
        }
      }
    `;
    const data = await this.gql<{
      issue: {
        identifier: string;
        title: string;
        description: string | null;
        createdAt: string;
        updatedAt: string;
        completedAt: string | null;
        state: { name: string };
        labels: { nodes: Array<{ name: string }> };
        comments: { nodes: Array<{ id: string; body: string; createdAt: string; user?: { name: string } }> };
        attachments: { nodes: Array<{ url: string; title?: string }> };
      } | null;
    }>(query, { id: ticketId });

    if (!data.issue) return null;
    const i = data.issue;
    return {
      id: i.identifier,
      title: i.title,
      description: i.description ?? '',
      state: i.state.name,
      labels: i.labels.nodes.map((l) => l.name),
      comments: i.comments.nodes.map((c) => ({
        id: c.id,
        author: c.user?.name ?? 'unknown',
        body: c.body,
        createdAt: c.createdAt,
      })),
      attachments: i.attachments.nodes.map((a) => ({
        url: a.url,
        mimeType: 'application/octet-stream',
        name: a.title,
      })),
      createdAt: i.createdAt,
      updatedAt: i.updatedAt,
      resolvedAt: i.completedAt ?? undefined,
    };
  }

  async listResolvedSince(sinceIso: string): Promise<Ticket[]> {
    const query = `
      query ResolvedIssues($teamKey: String!, $since: DateTimeOrDuration!) {
        issues(filter: {
          team: { key: { eq: $teamKey } }
          completedAt: { gte: $since }
        }, first: 50) {
          nodes { identifier }
        }
      }
    `;
    const data = await this.gql<{ issues: { nodes: Array<{ identifier: string }> } }>(query, {
      teamKey: this.teamKey,
      since: sinceIso,
    });
    const tickets: Ticket[] = [];
    for (const node of data.issues.nodes) {
      const full = await this.getTicket(node.identifier);
      if (full) tickets.push(full);
    }
    return tickets;
  }

  async findSimilarTickets(queryText: string, limit = 5): Promise<Array<{ id: string; title: string; state: string }>> {
    const query = `
      query SearchIssues($term: String!, $first: Int!) {
        searchIssues(term: $term, first: $first) {
          nodes { identifier title state { name } }
        }
      }
    `;
    const data = await this.gql<{
      searchIssues: { nodes: Array<{ identifier: string; title: string; state: { name: string } }> };
    }>(query, { term: queryText.slice(0, 120), first: limit });
    return data.searchIssues.nodes.map((n) => ({
      id: n.identifier,
      title: n.title,
      state: n.state.name,
    }));
  }

  async postComment(ticketId: string, body: string): Promise<{ commentId: string }> {
    const mutation = `
      mutation CreateComment($issueId: String!, $body: String!) {
        commentCreate(input: { issueId: $issueId, body: $body }) {
          success
          comment { id }
        }
      }
    `;
    const data = await this.gql<{ commentCreate: { comment: { id: string } } }>(mutation, {
      issueId: ticketId,
      body,
    });
    return { commentId: data.commentCreate.comment.id };
  }

  async setLabel(ticketId: string, label: string): Promise<void> {
    const lookup = await this.gql<{
      issue: { id: string; labels: { nodes: Array<{ id: string; name: string }> } } | null;
      issueLabels: { nodes: Array<{ id: string; name: string }> };
    }>(
      `query GetLabels($id: String!, $label: String!) {
        issue(id: $id) { id labels { nodes { id name } } }
        issueLabels(filter: { name: { eqIgnoreCase: $label } }) { nodes { id name } }
      }`,
      { id: ticketId, label },
    );
    const issue = lookup.issue;
    const targetLabel = lookup.issueLabels.nodes[0];
    if (!issue || !targetLabel) return;
    const labelIds = [...new Set([...issue.labels.nodes.map((l) => l.id), targetLabel.id])];
    await this.gql(
      `mutation UpdateIssueLabels($id: String!, $labelIds: [String!]!) {
        issueUpdate(id: $id, input: { labelIds: $labelIds }) { success }
      }`,
      { id: issue.id, labelIds },
    );
  }

  async hasCommentMarker(ticketId: string, marker: string): Promise<boolean> {
    const ticket = await this.getTicket(ticketId);
    if (!ticket) return false;
    return ticket.comments.some((c) => c.body.includes(marker));
  }
}
