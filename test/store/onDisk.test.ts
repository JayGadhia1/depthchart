// Folders compared as the disk has them: whether the config folder lies inside a project folder, and
// whether a folder is the home folder. On Windows a path can be spelt in another case, with / for \,
// or with a short 8.3 name (C:\Users\RUNNER~1); the comparisons must see through all three.
import { mkdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { isWithin, onDisk, samePath } from '../../src/store/onDisk.js';
import { tmpDir } from '../helpers.js';

it('finds a folder inside another on Windows whatever the case or the slashes, and never across drives or into a sibling', () => {
  const win = (outer: string, inner: string) => isWithin(outer, inner, 'win32');
  expect(win('C:\\Users\\Me\\proj', 'C:\\Users\\Me\\proj\\config\\depthchart')).toBe(true);
  expect(win('C:\\Users\\Me\\proj', 'c:\\users\\me\\PROJ\\Config\\depthchart')).toBe(true);
  expect(win('C:\\Users\\Me\\proj\\', 'C:/Users/Me/proj/config')).toBe(true);
  expect(win('c:/users/me/proj', 'C:\\Users\\Me\\proj')).toBe(true);
  expect(win('C:\\', 'C:\\Users\\Me\\AppData\\Roaming\\depthchart')).toBe(true);
  expect(win('C:\\Users\\Me\\proj', 'C:\\Users\\Me\\proj2\\config')).toBe(false);
  expect(win('C:\\Users\\Me\\proj', 'C:\\Users\\Me\\..proj\\config')).toBe(false);
  expect(win('C:\\Users\\Me\\proj', 'D:\\Users\\Me\\proj\\config')).toBe(false);
  expect(win('C:\\Users\\Me\\proj\\config', 'C:\\Users\\Me\\proj')).toBe(false);
  expect(samePath('C:\\Users\\Me', 'c:/users/me/', 'win32')).toBe(true);
  expect(samePath('C:\\Users\\Me', 'C:\\Users\\Me2', 'win32')).toBe(false);
});

it('compares by case elsewhere, as a case-sensitive disk does, and the root holds everything', () => {
  const posix = (outer: string, inner: string) => isWithin(outer, inner, 'linux');
  expect(posix('/home/me/proj', '/home/me/proj/config/depthchart')).toBe(true);
  expect(posix('/home/me/proj/', '/home/me/proj')).toBe(true);
  expect(posix('/home/me/proj', '/home/me/Proj/config')).toBe(false);
  expect(posix('/home/me/proj', '/home/me/projx')).toBe(false);
  expect(posix('/home/me/proj', '/home/me/..proj/x')).toBe(false);
  expect(posix('/', '/home/me/.config/depthchart')).toBe(true);
  expect(samePath('/home/me', '/home/me/', 'linux')).toBe(true);
  expect(samePath('/home/me', '/home/Me', 'linux')).toBe(false);
});

it('reads a folder as the disk spells it, through links, and a folder not made yet by its nearest folder that is', async () => {
  const base = await tmpDir();
  await mkdir(join(base, 'real', 'proj'), { recursive: true });
  await symlink(join(base, 'real'), join(base, 'link'));
  const real = onDisk(join(base, 'real', 'proj'));
  expect(onDisk(join(base, 'link', 'proj'))).toBe(real);
  // not made yet: the part that exists as the disk has it, the rest as given
  expect(onDisk(join(base, 'link', 'proj', 'config', 'depthchart'))).toBe(join(real, 'config', 'depthchart'));
  expect(isWithin(onDisk(join(base, 'link', 'proj')), onDisk(join(base, 'real', 'proj', 'config')))).toBe(true);
});
