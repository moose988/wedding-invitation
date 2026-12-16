import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../photo-bucket/app.js', import.meta.url), 'utf8');
const markup = source.match(/<section id="queueSection"[\s\S]*?<\/section>/)?.[0] || '';
const renderJobs = source.match(/function renderJobs\(\) \{[\s\S]*?\n\}/)?.[0] || '';

test('queue panel changes its heading and note only when all jobs failed', () => {
  assert.match(markup, /<h2 id="queueHeading">Saving your moments<\/h2>/);
  assert.match(markup, /<p id="queueNote" class="pb-subtle">\$\{online \? 'Uploading' : 'Local demo processing'\} · Keep this page open while saving\.<\/p>/);
  assert.match(renderJobs, /jobs\.length > 0 && jobs\.every\(job => job\.state === 'failed'\)/);
  assert.match(renderJobs, /\$\('#queueHeading'\)\.textContent = allFailed \? 'Not saved yet' : 'Saving your moments'/);
  assert.match(renderJobs, /\$\('#queueNote'\)\.textContent = allFailed \? 'These photos are still on this phone\. Use Retry or Remove below\.' : `\$\{online \? 'Uploading' : 'Local demo processing'\} · Keep this page open while saving\.`/);
  assert.match(renderJobs, /\$\('#queueHeading'\)/);
  assert.match(renderJobs, /\$\('#queueNote'\)/);
});
