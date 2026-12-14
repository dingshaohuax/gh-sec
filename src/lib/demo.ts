import { type Config, type Store, sourceName } from './configs'
import { type Repository, type RepoVariable } from './github'
import { createVaultKey, sealValue } from './vault'

export const demoPassword = 'ghsec-demo'
export const demoSource = 'octocat/gh-sec'
const projects = [
  ['web-dashboard', 'TypeScript'],
  ['api-server', 'Go'],
  ['personal-blog', 'Vue'],
  ['mobile-app', 'TypeScript'],
  ['docs-site', 'JavaScript'],
  ['data-pipeline', 'Python'],
  ['infra-tools', 'Shell'],
  ['design-system', 'TypeScript'],
  ['landing-page', 'HTML'],
  ['metrics-service', 'Go'],
  ['image-worker', 'Python'],
  ['app-starter', 'Vue'],
] as const

export async function createDemo(): Promise<Store> {
  const repos: Repository[] = projects.map(([name, language], index) => ({
    id: index + 1, full_name: 'octocat/' + name, language,
    private: ![2, 4, 7, 8, 11].includes(index),
    archived: false, fork: false, permissions: { push: true },
  }))
  const vault = await createVaultKey(demoPassword)
  const configs: Config[] = [
    { kind: 'Variable', name: 'SERVER_HOST', value: 'deploy.example.com' },
    { kind: 'Variable', name: 'SERVER_PORT', value: '22' },
    { kind: 'Secret', name: 'MAIN_SERVER_SSH_KEY', value: 'example-key' },
    { kind: 'Variable', name: 'DEPLOY_PATH', value: '/var/www/app' },
    { kind: 'Secret', name: 'DOCKER_PASSWORD', value: 'example-password' },
    { kind: 'Variable', name: 'NODE_ENV', value: 'production' },
  ]
  const variables = new Map<string, RepoVariable>()
  async function save(_repo: string, name: string, value: string) {
    variables.set(name, { name, value, updated_at: new Date().toISOString() })
  }
  for (const item of configs) {
    await save(demoSource, sourceName(item), item.kind === 'Secret'
      ? await sealValue(vault, item.name, item.value) : item.value)
  }
  const simulate = () => new Promise<void>(resolve => window.setTimeout(resolve, 160))
  return {
    listRepositories: async () => repos,
    listVariables: async () => [...variables.values()],
    createVariable: save,
    updateVariable: save,
    deleteVariable: async (_repo, name) => { variables.delete(name) },
    upsertVariable: simulate,
    putSecret: simulate,
  }
}
