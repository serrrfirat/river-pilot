import { setUnchosenArtifactView } from '../src/artifactView';

// The Artifacts library opens on its gallery on a device with no choice of its own. Tests
// written against its table start on the table; `artifact-gallery.test.tsx` sets the gallery
// back. Only `artifactView.ts` is imported here: a module this file loads is loaded before
// any test's `vi.mock`, and would be the real one in every test.
setUnchosenArtifactView('list');
