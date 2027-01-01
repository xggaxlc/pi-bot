/**
 * `pi-bot update` 的 fetch 失败分类只认英文文案（MISSING_REMOTE_REF_PATTERNS / UNREACHABLE_PATTERNS），
 * 所以 execGit 必须把 git 子进程的 locale 固定成 C：部署机是 zh_CN.UTF-8，
 * 中文 git 会打印「无法找到远程引用」，英文正则匹配不到，
 * 于是「远端分支被删」被误报成网络/笼统失败。这里用假 git 直接观测子进程拿到的 LC_ALL / LANG。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { execGit } from '../src/ops/update-git/index.js';

test('execGit 把 git 的 locale 固定成 C，不受用户 zh_CN 环境影响', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-git-locale-'));
  const fakeGit = path.join(dir, 'git');
  const prevPath = process.env.PATH;
  const prevLcAll = process.env.LC_ALL;
  const prevLang = process.env.LANG;
  try {
    // 假 git：只回显子进程实际看到的 locale，用来判断 execGit 有没有把它们覆盖成 C
    fs.writeFileSync(fakeGit, '#!/bin/sh\nprintf "%s|%s" "$LC_ALL" "$LANG"\n', 'utf8');
    fs.chmodSync(fakeGit, 0o755);

    process.env.PATH = `${dir}${path.delimiter}${prevPath ?? ''}`;
    process.env.LC_ALL = 'zh_CN.UTF-8';
    process.env.LANG = 'zh_CN.UTF-8';

    const result = execGit(['status']);

    assert.equal(result.code, 0, `假 git 应正常执行，stderr=${result.stderr}`);
    assert.equal(
      result.stdout,
      'C|C',
      'git 子进程必须跑在 LC_ALL=C / LANG=C 下；否则中文 git 报错无法被英文分类表识别',
    );
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevLcAll === undefined) delete process.env.LC_ALL;
    else process.env.LC_ALL = prevLcAll;
    if (prevLang === undefined) delete process.env.LANG;
    else process.env.LANG = prevLang;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
