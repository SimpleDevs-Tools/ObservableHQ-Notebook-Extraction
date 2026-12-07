import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import sharp from 'sharp';

const project = path.dirname(fileURLToPath(import.meta.url));
const profile = path.join(project, 'playwright-profile');
const viewport = { width: 1440, height: 900 };
const overlap = 180;
const usage = 'Usage: node capture-notebook.mjs <notebook-url> --output <directory> [--keep-screenshots]';

function contains(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

async function resolveOutput(value) {
  const requested = path.resolve(value);
  if (requested === path.parse(requested).root) throw new Error('Choose a dedicated output directory.');
  const reserved = [profile, path.join(project, 'node_modules'), path.join(path.dirname(project), '.git')];
  const protectedPaths = [project, process.cwd(), ...reserved];
  if (protectedPaths.some(entry => contains(requested, entry))
    || reserved.some(entry => contains(entry, requested))) {
    throw new Error('Choose a dedicated output directory outside the working directory itself, browser profile, and dependencies.');
  }
  let ancestor = requested;
  while (true) {
    try {
      const canonical = await fs.realpath(ancestor);
      if (path.relative(ancestor, canonical)) throw new Error('Output paths through symbolic links or junctions are unsupported.');
      break;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      ancestor = path.dirname(ancestor);
    }
  }
  await fs.mkdir(path.dirname(requested), { recursive: true });
  return requested;
}

async function login() {
  const context = await chromium.launchPersistentContext(profile, { headless: false, viewport });
  try {
    const closed = new Promise(resolve => context.once('close', resolve));
    const page = context.pages()[0] ?? await context.newPage();
    console.log('Sign in to ObservableHQ if needed, then close the Chromium window.');
    try {
      await page.goto('https://observablehq.com/', { waitUntil: 'domcontentloaded' });
    } catch (error) {
      if (!page.isClosed()) throw error;
    }
    await closed;
  } finally {
    await context.close();
  }
}

async function findNotebook(page) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    for (const frame of page.frames()) {
      if (await frame.locator('.observablehq--cell').count().catch(() => 0)) return frame;
    }
    await page.waitForTimeout(500);
  }
  throw new Error('Observable notebook cells did not render. Check the URL and your sign-in.');
}

function scrollState(frame) {
  return frame.evaluate(() => {
    const root = document.scrollingElement;
    return {
      y: window.scrollY,
      height: root.scrollHeight,
      max: Math.max(0, root.scrollHeight - root.clientHeight)
    };
  });
}

function scrollTo(frame, top) {
  return frame.evaluate(y => window.scrollTo({ top: y, behavior: 'instant' }), top);
}

async function warmUp(page, frame) {
  await page.waitForTimeout(5000);
  const main = page.mainFrame();
  for (const target of frame === main ? [main] : [main, frame]) {
    for (let step = 0; step < 1200; step++) {
      const before = await scrollState(target);
      if (before.y >= before.max) break;
      await scrollTo(target, Math.min(before.y + viewport.height, before.max));
      await page.waitForTimeout(150);
      if ((await scrollState(target)).y <= before.y) break;
    }
    await scrollTo(target, 0);
  }
  await page.waitForTimeout(1500);
}

async function capture(page, frame, rawDirectory) {
  const main = page.mainFrame();
  const inner = frame !== main && (await scrollState(frame)).max > 0;
  const target = inner ? frame : main;
  let clip = { x: 0, y: 0, ...viewport };
  if (inner) {
    const iframe = await frame.frameElement();
    await iframe.scrollIntoViewIfNeeded();
    const box = await iframe.boundingBox();
    if (!box || box.y < -1) throw new Error('Could not expose the top of the notebook iframe.');
    const x = Math.max(0, Math.ceil(box.x));
    const y = Math.max(0, Math.ceil(box.y));
    clip = {
      x, y,
      width: Math.min(viewport.width, Math.floor(box.x + box.width)) - x,
      height: Math.min(viewport.height, Math.floor(box.y + box.height)) - y
    };
    if (clip.width < 1 || clip.height < 1) throw new Error('The notebook iframe has no visible capture area.');
  }

  const increment = Math.max(1, clip.height - overlap);
  const strips = [];
  let covered = 0;
  let requested = 0;
  let number = 0;
  while (true) {
    await scrollTo(target, requested);
    await page.waitForTimeout(300);
    const { y, height, max } = await scrollState(target);
    const start = Math.round(y);
    const end = Math.min(height, start + clip.height);
    if (start > covered || end <= covered) throw new Error(`Screenshot coverage stopped at pixel ${covered}.`);

    const viewportImage = await page.screenshot({ animations: 'disabled', caret: 'hide' });
    const screenshot = inner ? await sharp(viewportImage).extract({
      left: clip.x, top: clip.y, width: clip.width, height: clip.height
    }).png().toBuffer() : viewportImage;
    number++;
    if (rawDirectory) {
      await fs.writeFile(path.join(rawDirectory, `viewport-${String(number).padStart(3, '0')}.png`), screenshot);
    }
    const length = end - covered;
    const input = await sharp(screenshot).extract({
      left: 0, top: covered - start, width: clip.width, height: length
    }).png().toBuffer();
    strips.push({ input, height: length });
    covered = end;
    if (covered >= height) break;
    const next = Math.min(start + increment, max);
    if (next <= start) throw new Error('The scrollable area is taller than the visible capture area.');
    requested = next;
  }
  console.log(`Captured ${number} viewports.`);
  return { strips, width: clip.width, height: covered };
}

async function writeExports(context, directory, { strips, width, height }) {
  let top = 0;
  const layers = strips.map(strip => {
    const layer = { input: strip.input, left: 0, top };
    top += strip.height;
    return layer;
  });
  await sharp({ create: { width, height, channels: 3, background: '#fff' }, limitInputPixels: false })
    .composite(layers).png().toFile(path.join(directory, 'notebook.png'));

  const page = await context.newPage();
  try {
    const pageHeight = viewport.height;
    const pages = [];
    let images = [];
    let remaining = pageHeight;
    for (const strip of strips) {
      for (let offset = 0; offset < strip.height;) {
        const length = Math.min(remaining, strip.height - offset);
        const image = length === strip.height ? strip.input : await sharp(strip.input)
          .extract({ left: 0, top: offset, width, height: length }).png().toBuffer();
        images.push(`<img height="${length}" src="data:image/png;base64,${image.toString('base64')}">`);
        offset += length;
        remaining -= length;
        if (remaining === 0) {
          pages.push(`<section>${images.join('')}</section>`);
          images = [];
          remaining = pageHeight;
        }
      }
    }
    if (images.length) pages.push(`<section>${images.join('')}</section>`);
    await page.setContent(`<!doctype html><style>
      @page { size: ${width}px ${pageHeight}px; margin: 0; }
      html, body { margin: 0; }
      section + section { break-before: page; }
      img { display: block; width: ${width}px; max-height: ${pageHeight}px; }
    </style>${pages.join('')}`, { waitUntil: 'load' });
    await page.pdf({ path: path.join(directory, 'notebook.pdf'), preferCSSPageSize: true, printBackground: true });
  } finally {
    await page.close();
  }
}

async function publish(directory, stage, output) {
  const previous = path.join(directory, 'previous');
  const existing = await fs.lstat(output).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing && (!existing.isDirectory() || existing.isSymbolicLink())) {
    throw new Error('The output path must be a regular directory.');
  }
  if (existing) await fs.rename(output, previous);
  try {
    await fs.rename(stage, output);
  } catch (error) {
    if (existing) await fs.rename(previous, output);
    throw error;
  }
  if (existing) await fs.rm(previous, { recursive: true });
}

async function run() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      output: { type: 'string', short: 'o' },
      'keep-screenshots': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' }
    }
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  if (positionals.length !== 1 || !values.output?.trim()) throw new Error(usage);
  const url = new URL(positionals[0]);
  if (url.origin !== 'https://observablehq.com' || url.pathname === '/' || url.username || url.password) {
    throw new Error('Provide an HTTPS notebook URL on observablehq.com.');
  }
  const output = await resolveOutput(values.output);
  await login();
  const work = await fs.mkdtemp(path.join(path.dirname(output), '.observable-capture-'));
  const stage = path.join(work, 'output');
  try {
    await fs.mkdir(stage);
    const raw = values['keep-screenshots'] ? path.join(stage, 'screenshots') : null;
    if (raw) await fs.mkdir(raw);
    const context = await chromium.launchPersistentContext(profile, { headless: true, viewport, deviceScaleFactor: 1 });
    try {
      const page = context.pages()[0] ?? await context.newPage();
      await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 60_000 });
      const frame = await findNotebook(page);
      await warmUp(page, frame);
      await writeExports(context, stage, await capture(page, frame, raw));
    } finally {
      await context.close();
    }
    await publish(work, stage, output);
    console.log(`Saved notebook.png and notebook.pdf in ${output}`);
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
    await fs.rmdir(work).catch(error => {
      if (error.code !== 'ENOTEMPTY') throw error;
      console.error(`Temporary directory retained at ${work}`);
    });
  }
}

run().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
