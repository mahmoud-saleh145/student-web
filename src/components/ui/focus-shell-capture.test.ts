import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const here = dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(resolve(here, p), 'utf8');

/** Strips comments so assertions target code rather than explanatory prose. */
const stripComments = (src: string) =>
  src.replace(/\{\/\*[\s\S]*?\*\/\}/g, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');

const BACKDROP = /backdrop-(blur|filter|brightness|contrast|grayscale|hue-rotate|invert|opacity|saturate|sepia)/;

/**
 * Regression guard for the Windows screenshot leak found on 2026-12-13.
 *
 * In Chrome 158 and Edge 159 on Windows, a protected (Widevine) video is kept
 * out of screenshots only while the browser presents it on its DirectComposition
 * overlay. A `backdrop-filter` element drawn over that video, once the video is
 * partly scrolled above the viewport, makes the browser composite the frames into
 * the ordinary window surface: GDI, DXGI Desktop Duplication and
 * Windows.Graphics.Capture then capture real lecture frames. The player page's
 * sticky header (FocusShell) had `backdrop-blur-md`, so scrolling down a little
 * during playback exposed the lecture. Opaque or translucent headers without a
 * backdrop filter keep captures black at every scroll offset.
 */
describe('protected player surface has no backdrop filter over the video', () => {
  const feedback = stripComments(read('./feedback.tsx'));
  const focusShell = feedback.slice(feedback.indexOf('export function FocusShell'));

  it('FocusShell (the player page shell) header uses no backdrop filter', () => {
    assert.ok(focusShell.length > 0, 'FocusShell not found');
    const header = focusShell.match(/<header[^>]*className="([^"]*)"/);
    const classes = header?.[1];
    if (classes === undefined) throw new Error('FocusShell header not found');
    assert.doesNotMatch(classes, BACKDROP);
    assert.match(classes, /\bsticky\b/, 'header is expected to stay sticky');
    assert.match(classes, /(^|\s)bg-surface(\s|$)/, 'header background must be opaque');
    assert.doesNotMatch(focusShell.slice(0, focusShell.indexOf('</header>')), BACKDROP);
  });

  it('the player page, DRM video and watermark add no backdrop filter of their own', () => {
    for (const file of ['../../app/player/[id]/page.tsx', '../protection/DrmVideo.tsx', '../protection/Watermark.tsx']) {
      assert.doesNotMatch(stripComments(read(file)), BACKDROP, file);
    }
  });
});
