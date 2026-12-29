import { execFileSync } from 'node:child_process';
import {
  linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = join(homedir(), 'Library/Mobile Documents/com~apple~CloudDocs/Mindlift');
const destination = fileURLToPath(new URL('../src/assets/audio/', import.meta.url));
const audioExtension = /\.(wav|wave|aif|aiff|aifc|caf|m4a|mp3|aac|flac|mp4|ogg|opus|alac|au)$/i;

function* discover(directory, media = false) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name.startsWith('._') || entry.name === '.DS_Store') continue;
    const path = join(directory, entry.name);
    if (!media && /\.band$/i.test(entry.name)) {
      if (!entry.isDirectory()) throw new Error('Expected package directory: ' + path);
      yield path;
    } else if (entry.isDirectory()) {
      yield* discover(path, media);
    } else if (media && audioExtension.test(entry.name)) {
      if (!entry.isFile()) throw new Error('Expected regular audio file: ' + path);
      yield path;
    }
  }
}

function normalize(name, folder = false) {
  const stripped = folder ? name.trim().replace(/^\d+(?:\.\d+)*[\s._-]*/, '') : name;
  const result = stripped.toLowerCase().replace(/\s+/g, '').normalize('NFC');
  if (!result || result === '.' || result === '..') throw new Error('Invalid name: ' + name);
  return result;
}

function planImport() {
  const jobs = new Map();
  for (const project of discover(source)) {
    const media = join(project, 'Media');
    if (!lstatSync(media).isDirectory()) throw new Error('Invalid Media directory: ' + media);
    const files = [...discover(media, true)];
    if (files.length !== 1) {
      throw new Error('Expected one audio file in ' + media + ', found ' + files.length);
    }

    const parts = relative(source, project).split(sep);
    const filename = normalize(parts.pop().slice(0, -5)) + '.m4a';
    let directory = destination;
    for (const part of parts) {
      directory = join(directory, normalize(part, true));
      const stat = lstatSync(directory, { throwIfNoEntry: false });
      if (stat && !stat.isDirectory()) throw new Error('Invalid output directory: ' + directory);
    }
    const output = join(directory, filename);
    if (jobs.has(output)) {
      throw new Error('Collision at ' + output + '\n' + jobs.get(output).input + '\n' + files[0]);
    }
    const existing = lstatSync(output, { throwIfNoEntry: false });
    if (existing && !existing.isFile()) throw new Error('Invalid output: ' + output);
    jobs.set(output, { input: files[0], skip: Boolean(existing) });
  }
  if (!jobs.size) throw new Error('No GarageBand packages found in ' + source);
  return jobs;
}

function convert(input, output) {
  const directory = dirname(output);
  mkdirSync(directory, { recursive: true });
  const temp = mkdtempSync(join(directory, '.import-'));
  try {
    const encoded = join(temp, 'audio.m4a');
    // Omit sample rate and channel overrides to inherit both from the source.
    execFileSync('/usr/bin/afconvert', [
      '-f', 'm4af', '-d', 'aac', '-b', '256000', input, encoded,
    ], { stdio: 'inherit' });
    // Publish only completed audio, without replacing a concurrently created file.
    linkSync(encoded, output);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

try {
  const args = process.argv.slice(2);
  if (args.some(arg => arg !== '--dry-run')) {
    throw new Error('Usage: node scripts/import-garageband-audio.mjs [--dry-run]');
  }
  const dryRun = args.includes('--dry-run');
  const jobs = planImport();
  let skipped = 0;
  for (const [output, { input, skip }] of jobs) {
    console.log(skip ? 'Skip' : dryRun ? 'Would convert' : 'Convert', input, '->', output);
    if (skip) skipped++;
    else if (!dryRun) convert(input, output);
  }
  console.log(dryRun ? 'Planned' : 'Converted', jobs.size - skipped, 'Skipped', skipped);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
