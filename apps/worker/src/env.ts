import { validRepo, type GitHubUser } from '../../../shared/github'

export type Bindings = {
  GITHUB_CLIENT_ID?: string
  GITHUB_CLIENT_SECRET?: string
  SESSION_SECRET?: string
  ALLOWED_GITHUB_USER?: string
  STORAGE_REPO?: string
  APP_ORIGIN?: string
}

export type WorkerEnvironment = {
  Bindings: Bindings
  Variables: {
    session: { token: string; user: GitHubUser; source: string }
  }
}

export function storageRepo(env: Bindings, login: string): string {
  const repo = env.STORAGE_REPO?.trim() || login + '/gh-sec'
  if (!validRepo(repo)) throw new Error('Invalid STORAGE_REPO')
  return repo
}
