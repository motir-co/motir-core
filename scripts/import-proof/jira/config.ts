// What the Jira loader reads from the environment (MOTIR-9331): the site, the
// project, the loading account, and one email-and-token pair per fixture person
// who wrote a comment. Nothing here is ever a flag, so no token reaches a shell
// history or a process list.
import type { FixturePerson, FixtureProject } from '../../../tests/fixtures/importSample/types';
import type { JiraCredential } from './jiraClient';

export type Env = Readonly<Record<string, string | undefined>>;

export interface LoaderConfig {
  /** The site's origin, e.g. `https://your-site.atlassian.net`. */
  site: string;
  projectKey: string;
  loader: JiraCredential;
  /** Fixture person id → that person's own credential. */
  authors: Map<string, JiraCredential>;
}

/** The variable pair of a fixture person: `P-1` → `JIRA_AUTHOR_P_1_EMAIL` / `_TOKEN`. */
export function authorVariables(personId: string): { email: string; token: string } {
  const stem = `JIRA_AUTHOR_${personId.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
  return { email: `${stem}_EMAIL`, token: `${stem}_TOKEN` };
}

/** The fixture people who wrote at least one comment, in the fixture's order. */
export function commentAuthors(project: FixtureProject): FixturePerson[] {
  const ids = new Set(
    project.items.flatMap((item) => item.comments.map((comment) => comment.authorId)),
  );
  return project.people.filter((person) => ids.has(person.id));
}

/** Every variable the loader needs, with what it holds. */
export function requiredVariables(project: FixtureProject): { name: string; holds: string }[] {
  return [
    { name: 'JIRA_SITE_URL', holds: 'the Jira Cloud site, e.g. https://your-site.atlassian.net' },
    { name: 'JIRA_PROJECT_KEY', holds: 'the key of the empty company-managed Scrum project' },
    { name: 'JIRA_EMAIL', holds: 'the loading account’s email' },
    { name: 'JIRA_API_TOKEN', holds: 'the loading account’s API token' },
    ...commentAuthors(project).flatMap(({ id, name }) => {
      const { email, token } = authorVariables(id);
      return [
        { name: email, holds: `the Jira email of comment author ${id} (${name})` },
        { name: token, holds: `the Jira API token of comment author ${id} (${name})` },
      ];
    }),
  ];
}

function siteOrigin(value: string): string {
  const url = URL.canParse(value) ? new URL(value) : null;
  // The token travels in a header on every call, so plain HTTP is refused.
  if (url?.protocol !== 'https:') throw new Error('JIRA_SITE_URL must be an https:// address');
  return url.origin;
}

/** Read the configuration, or throw naming every variable that is not set. */
export function readConfig(env: Env, project: FixtureProject): LoaderConfig {
  const value = (name: string): string => env[name]?.trim() ?? '';
  const missing = requiredVariables(project).filter(({ name }) => value(name) === '');
  if (missing.length > 0) {
    const lines = missing.map(({ name, holds }) => `  ${name}: ${holds}`);
    throw new Error(`these environment variables are not set:\n${lines.join('\n')}`);
  }
  const projectKey = value('JIRA_PROJECT_KEY');
  if (!/^[A-Z][A-Z0-9_]+$/.test(projectKey)) {
    throw new Error(`JIRA_PROJECT_KEY '${projectKey}' is not a Jira project key`);
  }
  return {
    site: siteOrigin(value('JIRA_SITE_URL')),
    projectKey,
    loader: { email: value('JIRA_EMAIL'), token: value('JIRA_API_TOKEN') },
    authors: new Map(
      commentAuthors(project).map(({ id }) => {
        const names = authorVariables(id);
        return [id, { email: value(names.email), token: value(names.token) }];
      }),
    ),
  };
}
