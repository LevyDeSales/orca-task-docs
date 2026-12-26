// The status bar item and the palette command that open the current project's board.
import { readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { setLang, t } from './lang'
import { findSources, hasTasks, isLocal, type Workspace } from './sources'

export const OPEN_COMMAND = 'board.open'
export const ITEM = 'open-board'
export const BOARD_FILE = 'board.taskboard'
const SUFFIX = '.taskboard'
/** A second press within this long creates the board the first press offered. */
export const CONFIRM_MS = 10_000
const LABEL = 'Task Docs'
/** The source the owner chose last, in any project. */
export const LAST = 'last'
/** What the board the button is about to open should show; read once, and only this soon. */
export const NEXT = 'next'
export const NEXT_MS = 15_000

/** A new board's file name: the title the board shows, without what a file name cannot hold. */
export function boardFileName(project: string): string {
  const safe = [...project.replace(/[\\/:*?"<>|\p{Cc}]+/gu, ' ').replace(/\s+/g, ' ').replace(/^[. ]+/, '').trim()]
    .slice(0, 60)
    .join('')
    .trim()
  return safe ? `${safe} ${t('task board', '작업 보드')}${SUFFIX}` : BOARD_FILE
}

/** The board file at the top of a workspace; `board.taskboard` wins over other names. */
export function findBoard(root: string): string | undefined {
  let names: string[]
  try {
    names = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(SUFFIX))
      .map((entry) => entry.name)
      .sort()
  } catch {
    return undefined
  }
  return names.includes(BOARD_FILE) ? BOARD_FILE : names[0]
}

export function registerBoardEntry(orca: OrcaWorkerApi): void {
  let offer: { workspaceId: string; timer: ReturnType<typeof setTimeout> } | undefined

  // A status bar item that cannot be updated must not stop the board from opening.
  const show = (text: string, tone: 'neutral' | 'warning', tooltip: string) =>
    orca.host
      .call('statusBar.update', { id: ITEM, text, tone, tooltip })
      .catch((error) => orca.log(`status bar not updated: ${(error as Error).message}`))

  const reset = () => {
    if (!offer) {
      return
    }
    clearTimeout(offer.timer)
    offer = undefined
    return show(LABEL, 'neutral', t('Open the task board', '작업 보드 열기'))
  }

  async function openBoardFile(workspaceId: string, path: string, switching: boolean): Promise<void> {
    if (switching) {
      await orca.host.call('workspace.open', { workspaceId })
    }
    await orca.host.call('editor.open', { workspaceId, path })
  }

  /**
   * From a project without tasks, a board file somewhere else, showing what was chosen last or,
   * the first time, the list to choose from. Nothing is written.
   */
  async function elsewhere(): Promise<boolean> {
    const { sources, workspaces } = await findSources(orca)
    const boards = sources.filter((source) => source.board)
    const files = workspaces.flatMap((row) => {
      const path = findBoard(row.path)
      return path ? [{ row, path }] : []
    })
    if (!boards.length || !files.length) {
      return false
    }
    const chosen = await orca.storage.get(LAST)
    const source = boards.find(({ id }) => id === chosen)
    const rank = ({ row }: { row: Workspace }) =>
      row.id === source?.id ? 0
      : source?.projectId && row.projectId === source.projectId ? 1
      : boards.some(({ id }) => id === row.id) ? 2
      : 3
    const [target] = files.sort((a, b) => rank(a) - rank(b))
    await orca.storage.set(NEXT, { source: source?.id ?? (boards.length === 1 ? boards[0]!.id : ''), at: Date.now() })
    await openBoardFile(target!.row.id, target!.path, true)
    return true
  }

  async function open(): Promise<string | undefined> {
    // Commands come without a locale; the board stores the one it was last shown in.
    setLang(String((await orca.storage.get('lang')) ?? ''))
    const current = (await orca.host.call('workspace.readContext'))?.workspaceId
    const { workspaces } = await orca.host.call('workspace.list')
    const here = workspaces.find(({ id }) => id === current)
    const { projects } = await orca.host.call('project.list')
    const project = here && projects.find((row) => row.id === here.projectId && isLocal(row.hostId))
    const original = workspaces.find(
      (row) => row.projectId === here?.projectId && isLocal(row.hostId) && row.path === project?.path
    )
    const own = here && isLocal(here.hostId) ? [here, original].filter((row) => !!row) : []
    // This workspace's board, or the one in the project's original checkout.
    for (const workspace of own) {
      const path = findBoard(workspace.path)
      if (path) {
        await reset()
        await openBoardFile(workspace.id, path, workspace.id !== here!.id)
        return undefined
      }
    }
    if (!own.some((row) => hasTasks(row.path)) && (await elsewhere())) {
      await reset()
      return undefined
    }
    if (!here) {
      await reset()
      return t('Open a project first, then press Task Docs.', '프로젝트를 먼저 연 다음 Task Docs를 누르세요.')
    }
    if (!isLocal(here.hostId)) {
      await reset()
      return t('Remote workspaces are not supported yet.', '원격 작업공간은 아직 지원하지 않습니다.')
    }
    // The same words the board shows at its top.
    const name = boardFileName(project?.name ?? here.name)
    if (offer?.workspaceId === here.id) {
      // `wx`: never over a file that appeared in the meantime.
      writeFileSync(join(here.path, name), '', { flag: 'wx' })
      await reset()
      await orca.host.call('editor.open', { workspaceId: here.id, path: name })
      return undefined
    }
    await reset()
    const hint = t(
      `No board in this project. Press again to create "${name}".`,
      `이 프로젝트에는 보드가 없습니다. 한 번 더 누르면 "${name}" 파일을 만듭니다.`
    )
    offer = { workspaceId: here.id, timer: setTimeout(() => void reset(), CONFIRM_MS) }
    offer.timer.unref?.()
    await show(t(`${LABEL}: create board?`, `${LABEL}: 보드 만들기?`), 'warning', hint)
    return hint
  }

  // Two quick presses must run one after the other, or both would only offer.
  let queue: Promise<unknown> = Promise.resolve()
  orca.commands.register(OPEN_COMMAND, () => {
    const next = queue.then(open)
    queue = next.catch((error) => orca.log(`${OPEN_COMMAND}: ${(error as Error).message}`))
    return next
  })
}
