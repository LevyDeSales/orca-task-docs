import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, beforeEach, mockHost, mountWorker, test } from 'orca/testing'
import { BOARD_FILE, boardFileName, findBoard } from '../src/board-entry'
import { setLang } from '../src/lang'
import * as main from '../src/worker'

let root = ''
let feature = ''
const HOME = process.env.HOME
beforeEach(() => {
  root = fs.mkdtempSync(join(tmpdir(), 'task-docs-entry-'))
  feature = fs.mkdtempSync(join(tmpdir(), 'task-docs-entry-wt-'))
  // Bots are read from the home folder: never the real one.
  process.env.HOME = root
})
afterEach(() => {
  setLang('ko')
  fs.rmSync(root, { recursive: true, force: true })
  fs.rmSync(feature, { recursive: true, force: true })
  process.env.HOME = HOME
})

function setup(current: string | null = 'w1', storage: Record<string, any> = {}) {
  const row = { id: 'w1', kind: 'worktree', name: 'main', project: 'demo', projectId: 'p1', path: root, branch: 'main', hostId: 'local' }
  const host = mockHost({
    storage,
    results: {
      'workspace.readContext': current ? { workspaceId: current, branch: 'main', displayName: 'main', terminals: [] } : null,
      'workspace.list': { workspaces: [row, { ...row, id: 'w2', path: feature }, { ...row, id: 'w3', hostId: 'ssh:x' }], truncated: false },
      'project.list': { projects: [{ id: 'p1', name: 'demo', kind: 'git', hostId: 'local', path: root }], truncated: false },
      'workspace.open': { opened: true },
      'editor.open': { opened: true },
      'statusBar.update': { ok: true }
    }
  })
  return { host, worker: mountWorker(main, { host }) }
}
type Host = ReturnType<typeof setup>['host']
const calls = (host: Host, method: string) => host.calls.filter((call) => call.method === method).map((call) => call.params)

test('the board file: board.taskboard first, then by name, only files at the top', () => {
  assert.equal(findBoard(root), undefined)
  fs.mkdirSync(join(root, 'folder.taskboard'))
  fs.writeFileSync(join(root, 'zebra.taskboard'), '')
  fs.writeFileSync(join(root, 'garden.TaskBoard'), '')
  assert.equal(findBoard(root), 'garden.TaskBoard')
  fs.writeFileSync(join(root, BOARD_FILE), '')
  assert.equal(findBoard(root), BOARD_FILE)
  assert.equal(findBoard(join(root, 'missing')), undefined)
})

test('one press opens the board of the current workspace and writes nothing', async () => {
  fs.writeFileSync(join(feature, 'garden.taskboard'), '')
  fs.writeFileSync(join(root, BOARD_FILE), '')
  const { host, worker } = setup('w2')
  await (await worker).command('board.open')
  assert.deepEqual(calls(host, 'editor.open'), [{ workspaceId: 'w2', path: 'garden.taskboard' }])
  assert.deepEqual(calls(host, 'workspace.open'), [])
  assert.deepEqual(fs.readdirSync(feature), ['garden.taskboard'])
})

test('a worktree without a board opens the one of the original checkout', async () => {
  fs.writeFileSync(join(root, BOARD_FILE), '')
  const { host, worker } = setup('w2')
  await (await worker).command('board.open')
  assert.deepEqual(calls(host, 'workspace.open'), [{ workspaceId: 'w1' }])
  assert.deepEqual(calls(host, 'editor.open'), [{ workspaceId: 'w1', path: BOARD_FILE }])
  assert.deepEqual(fs.readdirSync(feature), [])
})

test('without a board the first press only offers; the second creates it', async () => {
  const { host, worker } = setup('w1')
  const first = await (await worker).command('board.open')
  assert.match(String(first), /Press again to create "demo task board\.taskboard"/)
  assert.deepEqual(fs.readdirSync(root), [])
  assert.deepEqual(calls(host, 'editor.open'), [])
  assert.equal((calls(host, 'statusBar.update').at(-1) as any).tone, 'warning')

  await (await worker).command('board.open')
  assert.deepEqual(fs.readdirSync(root), ['demo task board.taskboard'])
  assert.equal(fs.readFileSync(join(root, 'demo task board.taskboard'), 'utf8'), '')
  assert.deepEqual(calls(host, 'editor.open'), [{ workspaceId: 'w1', path: 'demo task board.taskboard' }])
  assert.equal((calls(host, 'statusBar.update').at(-1) as any).tone, 'neutral')
})

test('a new board is named after its title, whatever the project is called', () => {
  setLang('en')
  assert.equal(boardFileName('Horta da praça'), 'Horta da praça task board.taskboard')
  assert.equal(boardFileName('../a/b: "c"?'), 'a b c task board.taskboard')
  assert.equal(boardFileName(' .. '), BOARD_FILE)
  assert.ok(Buffer.byteLength(boardFileName('작'.repeat(200))) <= 255)
  setLang('ko-KR')
  assert.equal(boardFileName('demo'), 'demo 작업 보드.taskboard')
})

test('the messages are Korean after the board was shown in Korean', async () => {
  const { worker } = setup('w1', { lang: 'ko-KR' })
  assert.match(String(await (await worker).command('board.open')), /보드가 없습니다/)
})

test('no workspace, or a remote one, says so and writes nothing', async () => {
  for (const [current, message] of [[null, /did not say which project or bot is in front/], ['w3', /Remote workspaces/]] as const) {
    const { host, worker } = setup(current)
    assert.match(String(await (await worker).command('board.open')), message)
    assert.match(String(await (await worker).command('board.open')), message)
    assert.deepEqual(calls(host, 'editor.open'), [])
  }
  assert.deepEqual(fs.readdirSync(root), [])
})
