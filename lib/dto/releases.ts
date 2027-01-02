// A project's releases as they cross the DTO boundary (Story MOTIR-7138). A release
// belongs to the project, which its repositories are already linked to. `releaseDate` is
// a `YYYY-MM-DD` calendar day, never an instant, so it carries no timezone.

export type ProjectReleaseStage = 'planned' | 'released';

export interface ProjectReleaseDto {
  id: string;
  version: string;
  releaseDate: string;
  /** What is in the release, as typed, line breaks included. Null when not written yet. */
  description: string | null;
  stage: ProjectReleaseStage;
}

/** What a create sends. */
export interface CreateReleaseInput {
  version: string;
  releaseDate: string;
  description: string | null;
}

/** What an edit sends: a field left out keeps its stored value. */
export type UpdateReleaseInput = Partial<CreateReleaseInput>;
