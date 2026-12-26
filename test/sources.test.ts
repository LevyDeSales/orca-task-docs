import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, beforeEach, mockHost, mountWorker, test } from 'orca/testing'
import { setLang } from '../src/lang'
import type { Board } from '../src/protocol'
import * as main from '../src/worker'

type Full = Extract<Board, { unchanged: false }>

let home = ''
const HOME = process.env.HOME
const at = (...parts: string[]) => join(home, ...parts)
const task = (folder: string, title: string) => {
  fs.mkdirSync(at(folder, 'tasks', 'T1'), { recursive: true })
  fs.writeFileSync(at(folder, 'tasks', 'T1', 'T1.md'), `---\nid: T1\ntitle: ${title}\nstatus: todo\nagent: orchestrator\nrun: run_000000000000\n---\n`)
}
const bot = (folder: string, name?: string) => {
  task(`.orca/bots/${folder}`, 'Sample job')
  if (name) fs.writeFileSync(at('.orca/bots', folder, 'bot.json'), JSON.stringify({ name }))
}

beforeEach(() => {
  setLang('en')
  home = fs.mkdtempSync(join(tmpdir(), 'task-docs-sources-'))
  // Bots are read from the home folder: never the real one.
  process.env.HOME = home
  // `empty` has no tasks; `demo` has; `demo-wt` is its worktree without them.
  for (const folder of ['empty', 'demo', 'demo-wt']) fs.mkdirSync(at(folder))
  task('demo', 'Demo task')
})
afterEach(() => {
  process.env.HOME = HOME
  setLang('ko')
  fs.rmSync(home, { recursive: true, force: true })
})

const row = (id: string, projectId: string, folder: string, name = 'main') => ({ id, kind: 'worktree', name, projectId, path: at(folder), branch: 'main', hostId: 'local' })

function setup(current: string | null, storage: Record<string, any> = {}) {
  const host = mockHost({
    storage,
    results: {
      'workspace.readContext': current ? { workspaceId: current, branch: 'main', displayName: 'main', terminals: [] } : null,
      'workspace.list': { workspaces: [row('empty', 'p0', 'empty'), row('demo', 'p1', 'demo'), row('wt', 'p1', 'demo-wt', 'feature')], truncated: false },
      'project.list': { projects: [{ id: 'p0', name: 'Empty', kind: 'git', hostId: 'local', path: at('empty') }, { id: 'p1', name: 'Demo', kind: 'git', hostId: 'local', path: at('demo') }], truncated: false },
      'workspace.open': { opened: true },
      'editor.open': { opened: true },
      'statusBar.update': { ok: true }
    }
  })
  return { host, worker: mountWorker(main, { host }) }
}
type Worker = Awaited<ReturnType<typeof setup>['worker']>
const load = async (worker: Worker, input = {}) => (await worker.request('board.load', input)) as Full
const calls = (host: ReturnType<typeof setup>['host'], method: string) => host.calls.filter((call) => call.method === method).map((call) => call.params)

test('every project and bot with tasks can be chosen, by name', async () => {
  bot('jobs', 'Sample Jobs')
  bot('plain')
  fs.mkdirSync(at('.orca/bots/no-tasks'), { recursive: true })
  const board = await load(await setup('demo').worker)
  assert.deepEqual(board.places.map(({ id, label, kind, board }) => [id, label, kind, board]), [
    ['demo', 'Demo', 'project', true],
    ['empty', 'Empty', 'project', false],
    ['bot:plain', 'plain', 'bot', true],
    ['bot:jobs', 'Sample Jobs', 'bot', true]
  ])
  assert.equal(board.places[2]!.path, '~/.orca/bots/plain')
  assert.equal(board.project, 'Demo')
})

test('a tasks folder with no main task in it is not listed as a board', async () => {
  fs.mkdirSync(at('empty', 'tasks', 'roles'), { recursive: true })
  const board = await load(await setup('demo').worker)
  assert.equal(board.places.find(({ id }) => id === 'empty')!.board, false)
})

test('a project without tasks asks to choose; the choice then holds wherever there are none', async () => {
  bot('jobs', 'Sample Jobs')
  const storage: Record<string, any> = {}
  const worker = await setup('empty', storage).worker
  const first = await load(worker)
  assert.deepEqual([first.place.id, first.exists, first.tasks.length], ['', false, 0])
  assert.equal(((await worker.request('board.load', { workspaceId: '', rev: first.rev })) as Board).unchanged, true)

  await worker.request('place.set', { workspaceId: 'bot:jobs' })
  const chosen = await load(worker, { workspaceId: 'bot:jobs' })
  assert.equal(chosen.project, 'Sample Jobs')
  assert.equal(chosen.tasks[0]!.fields.title, 'Sample job')
  assert.equal(chosen.dir, at('.orca/bots/jobs/tasks'))
  assert.equal((await load(worker)).place.id, 'bot:jobs')
  // With nothing in front, as in a bot's own space, the last choice.
  for (const current of ['empty', null]) {
    assert.equal((await load(await setup(current, { last: 'bot:jobs' }).worker)).place.id, 'bot:jobs')
  }
})

test('a project shows its own tasks until another board is chosen there', async () => {
  bot('jobs')
  assert.equal((await load(await setup('demo', { last: 'bot:jobs' }).worker)).place.id, 'demo')
  assert.equal((await load(await setup('wt', { last: 'bot:jobs' }).worker)).place.id, 'demo')
  assert.equal((await load(await setup('demo', { 'place:p1': 'bot:jobs' }).worker)).place.id, 'bot:jobs')
  // A choice that is gone is forgotten.
  assert.equal((await load(await setup('demo', { 'place:p1': 'bot:gone' }).worker)).place.id, 'demo')
})

test('a bot board is read and written in its own folder; nothing else is reachable', async () => {
  bot('jobs')
  const worker = await setup('empty').worker
  await worker.request('field.set', { workspaceId: 'bot:jobs', id: 'T1', key: 'status', from: 'todo', to: 'doing' })
  assert.match(fs.readFileSync(at('.orca/bots/jobs/tasks/T1/T1.md'), 'utf8'), /status: doing/)
  for (const workspaceId of ['bot:..', 'bot:../../demo', 'bot:nobody']) {
    await assert.rejects(worker.request('doc.get', { workspaceId, id: 'T1' }), (error: any) => error.code === 'invalid_params')
  }
})

test('the button, from a project without tasks, opens a board file elsewhere and creates nothing', async () => {
  bot('jobs')
  fs.writeFileSync(at('demo', 'board.taskboard'), '')
  const { host, worker } = setup('empty', { last: 'bot:jobs' })
  assert.equal(await (await worker).command('board.open'), undefined)
  assert.deepEqual(calls(host, 'workspace.open'), [{ workspaceId: 'demo' }])
  assert.deepEqual(calls(host, 'editor.open'), [{ workspaceId: 'demo', path: 'board.taskboard' }])
  assert.deepEqual(fs.readdirSync(at('empty')), [])
})

test('the board the button opens shows the last choice, once, not the tasks beside it', async () => {
  bot('jobs')
  fs.writeFileSync(at('demo', 'board.taskboard'), '')
  const worker = await setup('demo', { next: { source: 'bot:jobs', at: Date.now() } }).worker
  assert.equal((await load(worker)).place.id, 'bot:jobs')
  assert.equal((await load(worker)).place.id, 'demo')
  const late = await setup('demo', { next: { source: 'bot:jobs', at: Date.now() - 60_000 } }).worker
  assert.equal((await load(late)).place.id, 'demo')
})

test('the button, with a board file here but no tasks, opens it where it is', async () => {
  bot('jobs')
  fs.writeFileSync(at('empty', 'board.taskboard'), '')
  const { host, worker } = setup('empty')
  await (await worker).command('board.open')
  assert.deepEqual(calls(host, 'workspace.open'), [])
  assert.deepEqual(calls(host, 'editor.open'), [{ workspaceId: 'empty', path: 'board.taskboard' }])
})

test('with no board file anywhere the button still offers to create one here', async () => {
  bot('jobs')
  const { worker } = setup('empty')
  assert.match(String(await (await worker).command('board.open')), /Press again to create/)
})
