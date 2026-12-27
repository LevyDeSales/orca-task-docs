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

test('a project without tasks shows itself, offers the others, and keeps what is chosen there', async () => {
  bot('jobs', 'Sample Jobs')
  const storage: Record<string, any> = {}
  const worker = await setup('empty', storage).worker
  const first = await load(worker)
  assert.deepEqual([first.place.id, first.exists, first.tasks.length], ['empty', false, 0])
  assert.ok(first.places.some(({ id, board }) => id === 'bot:jobs' && board))
  const list = await load(worker, { workspaceId: '' })
  assert.equal(list.place.id, '')
  assert.equal(((await worker.request('board.load', { workspaceId: '', rev: list.rev })) as Board).unchanged, true)

  await worker.request('place.set', { workspaceId: 'bot:jobs' })
  const chosen = await load(worker, { workspaceId: 'bot:jobs' })
  assert.equal(chosen.project, 'Sample Jobs')
  assert.equal(chosen.tasks[0]!.fields.title, 'Sample job')
  assert.equal(chosen.dir, at('.orca/bots/jobs/tasks'))
  assert.equal((await load(worker)).place.id, 'bot:jobs')
  // Chosen in one place, it is not shown in another by itself.
  assert.equal((await load(await setup('empty', { last: 'bot:jobs' }).worker)).place.id, 'empty')
  // Only with nothing in front, the last choice.
  assert.equal((await load(await setup(null, { last: 'bot:jobs' }).worker)).place.id, 'bot:jobs')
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

test('the button never goes to a board of another project or bot', async () => {
  bot('jobs')
  fs.writeFileSync(at('demo', 'board.taskboard'), '')
  fs.writeFileSync(at('.orca/bots/jobs', 'untitled.taskboard'), '')
  const { host, worker } = setup('empty', { last: 'bot:jobs', 'place:p0': 'bot:jobs' })
  assert.match(String(await (await worker).command('board.open')), /Press again to create "Empty task board\.taskboard"/)
  assert.deepEqual(calls(host, 'workspace.open'), [])
  assert.deepEqual(calls(host, 'editor.open'), [])
  assert.deepEqual(fs.readdirSync(at('empty')), [])
})

test('the button, with a board file here but no tasks, opens it where it is', async () => {
  bot('jobs')
  fs.writeFileSync(at('empty', 'board.taskboard'), '')
  const { host, worker } = setup('empty')
  await (await worker).command('board.open')
  assert.deepEqual(calls(host, 'workspace.open'), [])
  assert.deepEqual(calls(host, 'editor.open'), [{ workspaceId: 'empty', path: 'board.taskboard' }])
})

test('from inside a bot, the button opens that bot\'s board and the board shows that bot', async () => {
  bot('jobs', 'Sample Jobs')
  bot('chef', 'Chef')
  fs.writeFileSync(at('.orca/bots/jobs', 'untitled.taskboard'), '')
  fs.writeFileSync(at('.orca/bots/chef', 'board.taskboard'), '')
  // Orca shows a bot's space as a folder workspace of its own.
  const folder = (id: string, name: string, path: string) => ({ id, kind: 'folder', name, projectId: null, path: at(path), branch: null, hostId: 'local' })
  const host = mockHost({
    storage: { last: 'bot:jobs' },
    results: {
      'workspace.readContext': { workspaceId: 'folder:chef', branch: '', displayName: 'Chef', terminals: [] },
      'workspace.list': { workspaces: [row('demo', 'p1', 'demo'), folder('folder:jobs', 'Sample Jobs', '.orca/bots/jobs'), folder('folder:chef', 'Chef', '.orca/bots/chef')], truncated: false },
      'project.list': { projects: [{ id: 'p1', name: 'Demo', kind: 'git', hostId: 'local', path: at('demo') }], truncated: false },
      'workspace.open': { opened: true },
      'editor.open': { opened: true },
      'statusBar.update': { ok: true }
    }
  })
  const worker = await mountWorker(main, { host })
  assert.equal(await worker.command('board.open'), undefined)
  assert.deepEqual(calls(host as any, 'workspace.open'), [])
  assert.deepEqual(calls(host as any, 'editor.open'), [{ workspaceId: 'folder:chef', path: 'board.taskboard' }])
  const board = await load(worker)
  assert.equal(board.place.id, 'bot:chef')
  assert.equal(board.tasks[0]!.fields.title, 'Sample job')
  // Each bot is listed once, as a bot, even when its folder is also a workspace.
  assert.deepEqual(board.places.map(({ id }) => id), ['demo', 'bot:chef', 'bot:jobs'])
})

test('a bot without tasks shows itself, never the board chosen last elsewhere', async () => {
  bot('jobs')
  fs.mkdirSync(at('.orca/bots/quiet'), { recursive: true })
  const folder = { id: 'folder:quiet', kind: 'folder', name: 'Quiet', projectId: null, path: at('.orca/bots/quiet'), branch: null, hostId: 'local' }
  const host = mockHost({
    storage: { last: 'bot:jobs' },
    results: {
      'workspace.readContext': { workspaceId: 'folder:quiet', branch: '', displayName: 'Quiet', terminals: [] },
      'workspace.list': { workspaces: [folder], truncated: false },
      'project.list': { projects: [], truncated: false },
      'statusBar.update': { ok: true }
    }
  })
  const worker = await mountWorker(main, { host })
  const board = await load(worker)
  assert.deepEqual([board.place.id, board.place.kind, board.project, board.exists], ['folder:quiet', 'bot', 'Quiet', false])
  assert.match(String(await worker.command('board.open')), /Press again to create "Quiet task board\.taskboard"/)
})

test('with nothing in front the button says so, and goes nowhere', async () => {
  bot('jobs')
  fs.writeFileSync(at('demo', 'board.taskboard'), '')
  const { host, worker } = setup(null, { last: 'bot:jobs' })
  assert.match(String(await (await worker).command('board.open')), /did not say which project or bot is in front/)
  assert.deepEqual(calls(host, 'editor.open'), [])
  assert.deepEqual(calls(host, 'workspace.open'), [])
})

test('with no board file anywhere the button still offers to create one here', async () => {
  bot('jobs')
  const { worker } = setup('empty')
  assert.match(String(await (await worker).command('board.open')), /Press again to create/)
})
