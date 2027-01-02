import { readFileSync } from 'node:fs';
import { Registry, type ToolSpec } from './registry.js';

// One illustrative adapter contract per opt-in server. Never copy launch configuration,
// descriptions, user settings, credentials or live tools/list data into the catalog.
function example<const Id extends string, const F extends ToolSpec['input']>(id: Id, domain: string, description: string, input: F) {
  return Object.freeze({ id, domain, description, input: Object.freeze(input) });
}

const deduplicate = example('token-optimizer.deduplicate', 'text', 'Deduplicate repeated lines of text locally, preserving order.', { text: 'string' });
export const exampleSpecs: readonly ToolSpec[] = Object.freeze([
  example('arcmira.search_transcripts', 'media', 'Search YouTube video transcripts.', { query: 'string' }),
  example('browser-use.run_task', 'browser', 'Describe a browser automation task.', { task: 'string' }),
  example('browserbase.list_sessions', 'browser', 'List cloud browser sessions.', { limit: 'integer' }),
  example('clickhouse.list_tables', 'database', 'List tables in a ClickHouse database.', { database: 'string' }),
  example('cloudflare-docs.search', 'docs', 'Search Cloudflare developer documentation.', { query: 'string' }),
  example('cloudflare-observability.logs', 'observability', 'Find worker logs by service.', { service: 'string' }),
  example('cloudflare-workers-bindings.list', 'cloud', 'List bindings for a deployed worker.', { worker: 'string' }),
  example('cloudflare-workers-builds.list', 'cloud', 'List worker builds and deployment status.', { worker: 'string' }),
  example('codescene.code_health', 'code', 'Inspect code health for a file.', { path: 'string' }),
  example('confluence.search_pages', 'docs', 'Search Confluence pages by text.', { query: 'string' }),
  example('context7.query_docs', 'docs', 'Look up library API documentation.', { library: 'string', query: 'string' }),
  example('deja-vu.recall', 'memory', 'Find a past coding session.', { query: 'string' }),
  example('devfleet.list_tasks', 'agents', 'List agent tasks in a project.', { project: 'string' }),
  example('ecc-memory-vault.memory_search', 'memory', 'Search project and team memory.', { query: 'string' }),
  example('evalview.list_tests', 'testing', 'List regression tests for an agent.', { agent: 'string' }),
  example('exa-web-search.search', 'web', 'Search the web for research sources.', { query: 'string' }),
  example('fal-ai.describe_model', 'media', 'Inspect an image or video model.', { model: 'string' }),
  example('filesystem.list_directory', 'files', 'List files and directories under a path.', { path: 'string' }),
  example('firecrawl.scrape', 'web', 'Scrape a web page as text.', { url: 'string' }),
  example('github.search_issues', 'code', 'Search repository issues and pull requests.', { query: 'string' }),
  example('ito-compute.ito_status', 'compute', 'Inspect compute job status.', { job: 'string' }),
  example('jira.search_issues', 'tracking', 'Search Jira issues using JQL.', { jql: 'string' }),
  example('laraplugins.search', 'code', 'Find Laravel plugins by keyword.', { query: 'string' }),
  example('longhand.search_history', 'memory', 'Search session history for a phrase.', { query: 'string' }),
  example('magic.search_components', 'design', 'Find UI components.', { query: 'string' }),
  example('memory.search_nodes', 'memory', 'Search a persistent knowledge graph.', { query: 'string' }),
  example('memxus.recall', 'memory', 'Search shared assistant memory.', { query: 'string' }),
  example('mnemosyne-os.memory_search', 'memory', 'Find desktop memory entries by topic.', { query: 'string' }),
  example('nexus.nexus_stats', 'observability', 'Inspect local model usage statistics.', {}),
  example('npmscan.inspect_package', 'security', 'Check an npm package version.', { name: 'string', version: 'string' }),
  example('omega-memory.search', 'memory', 'Find notes using semantic search.', { query: 'string' }),
  example('parallel-search.web_search', 'web', 'Search the web for a research objective.', { objective: 'string' }),
  example('playwright.navigate', 'browser', 'Navigate a browser to a page.', { url: 'string' }),
  example('railway.list_deployments', 'cloud', 'List Railway project deployments.', { project: 'string' }),
  example('sequential-thinking.step', 'reasoning', 'Record a reasoning step.', { thought: 'string', complete: 'boolean' }),
  example('supabase.list_tables', 'database', 'List database tables in a schema.', { schema: 'string' }),
  deduplicate,
  example('vercel.list_deployments', 'cloud', 'List Vercel project deployments.', { project: 'string' })
]);

export const localTool = deduplicate.id;

export function createCatalogRegistry() {
  const url = new URL('../../../../mcp-configs/mcp-servers.json', import.meta.url);
  const config: unknown = JSON.parse(readFileSync(url, 'utf8'));
  if (!config || typeof config !== 'object' || !('mcpServers' in config) ||
      !config.mcpServers || typeof config.mcpServers !== 'object' || Array.isArray(config.mcpServers)) {
    throw new Error('Expected the ECC server catalog');
  }
  const ids = new Set(Object.keys(config.mcpServers));
  const registry = new Registry();
  for (const spec of exampleSpecs) {
    const [server] = spec.id.split('.');
    if (!server || !ids.delete(server)) throw new Error('Server catalog mismatch');
    registry.declare(spec);
  }
  if (ids.size) throw new Error('Uncatalogued MCP server');
  registry.register(deduplicate, ({ text }) => {
    const lines = text.split('\n');
    const unique = [...new Set(lines)];
    return { text: unique.join('\n'), removed: lines.length - unique.length };
  });
  return registry;
}
