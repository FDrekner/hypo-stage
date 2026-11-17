import type { GitHubClient, IssueDetails, PullRequestDetails } from '../../src/github/client';

/** GitHub client that serves fixture data and records writes instead of performing them. */
export class FakeGitHub implements GitHubClient {
  readonly writes: Array<{ op: 'createIssue' | 'closeIssue'; repository: string; args: unknown }> = [];
  private readonly pulls = new Map<string, PullRequestDetails>();
  private readonly issues = new Map<string, IssueDetails>();
  private nextIssue = 1000;

  addPullRequest(pr: PullRequestDetails): void {
    this.pulls.set(`${pr.repository}#${pr.number}`, pr);
  }

  addIssue(issue: IssueDetails): void {
    this.issues.set(`${issue.repository}#${issue.number}`, issue);
  }

  async getPullRequest(repository: string, number: number): Promise<PullRequestDetails> {
    const pr = this.pulls.get(`${repository}#${number}`);
    if (!pr) throw new Error(`Fixture has no pull request ${repository}#${number}`);
    return pr;
  }

  async getIssue(repository: string, number: number): Promise<IssueDetails> {
    const issue = this.issues.get(`${repository}#${number}`);
    if (!issue) throw new Error(`Fixture has no issue ${repository}#${number}`);
    return issue;
  }

  async createIssue(repository: string, issue: { title: string; body: string; labels: string[] }) {
    const number = this.nextIssue++;
    this.writes.push({ op: 'createIssue', repository, args: issue });
    return { number, url: `https://github.com/${repository}/issues/${number}` };
  }

  async closeIssue(repository: string, number: number, comment: string): Promise<void> {
    this.writes.push({ op: 'closeIssue', repository, args: { number, comment } });
  }
}
