/**
 * 回归（upstream issue #3）：装配层始终注入 projectDirResolver 时，
 * 写入 project/key 仍必须补 `.cwd` 归属标记（不能只在 resolver === null 时写）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore, CWD_MARKER, normalizeProjectCwd, projectHash } from '../lib/store.js'

test('注入 projectDirResolver 时写入 project/key 仍会补 .cwd 标记', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-cwd-marker-'))
  try {
    const cwd = '/work/alpha/'
    const store = new MemoryStore(dir, {
      projectDirResolver: (c) => join(dir, 'projects', projectHash(c)),
    })
    const agent = { session: { id: 's1', header: { cwd } } }
    const res = store.add('project', 'hello marker', agent)
    assert.equal(res.ok, true)
    const bucket = join(dir, 'projects', projectHash(cwd))
    const marker = join(bucket, CWD_MARKER)
    assert.equal(existsSync(marker), true, '必须写出 .cwd')
    assert.equal(readFileSync(marker, 'utf8').trim(), normalizeProjectCwd(cwd))

    // 已存在标记时保留原值，不被后续写覆盖
    writeFileSync(marker, '/other/place\n')
    store.add('key', 'second write', agent)
    assert.equal(readFileSync(marker, 'utf8').trim(), '/other/place')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
