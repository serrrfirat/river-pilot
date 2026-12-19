import { storedPreference } from './storedPreference';

/** How the Artifacts library lays out its pages: as tiles with a preview of each, or as a table. */
export type ArtifactView = 'gallery' | 'list';

let unchosenView: ArtifactView = 'gallery';

/**
 * The view a device with no choice of its own starts on. Tests written against the table pin
 * it to `list` in `tests/artifact-view.setup.ts`, which imports this module alone so that it
 * loads none of the app ahead of a test's mocks.
 */
export function setUnchosenArtifactView(view: ArtifactView): void {
  unchosenView = view;
}

/** This device's choice of view for the Artifacts library. */
export const artifactView = storedPreference<ArtifactView>('river-pilot-artifact-view', (saved) =>
  saved === 'gallery' || saved === 'list' ? saved : unchosenView,
);
