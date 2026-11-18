export type GitHubEvent = {
  id: string;
  type: string;
  actor: { login: string };
  repo: { name: string };
  created_at: string;
  payload: Record<string, any>;
};
