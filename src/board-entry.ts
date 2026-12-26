// The status bar item and the palette command that open the current project's board.
import { readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { setLang, t } from './lang'

export const OPEN_COMMAND = 'board.open'
export const ITEM = 'open-board'
export const BOARD_FILE = 'board.taskboard'
const SUFFIX = '.taskboard'
/** A second press within this long creates the board the first press offered. */
export const CONFIRM_MS = 10_000
const LABEL = 'Task Docs'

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

  async function open(): Promise<string | undefined> {
    // Commands come without a locale; the board stores the one it was last shown in.
    setLang(String((await orca.storage.get('lang')) ?? ''))
    const current = (await orca.host.call('workspace.readContext'))?.workspaceId
    const { workspaces } = await orca.host.call('workspace.list')
    const here = workspaces.find(({ id }) => id === current)
    if (!here) {
      await reset()
      return t('Open a project first, then press Task Docs.', '프로젝트를 먼저 연 다음 Task Docs를 누르세요.')
    }
    const local = (hostId: string | null) => hostId === null || hostId === 'local'
    if (!local(here.hostId)) {
      await reset()
      return t('Remote workspaces are not supported yet.', '원격 작업공간은 아직 지원하지 않습니다.')
    }
    const { projects } = await orca.host.call('project.list')
    const project = projects.find((row) => row.id === here.projectId && local(row.hostId))
    const original = workspaces.find(
      (row) => row.projectId === here.projectId && local(row.hostId) && row.path === project?.path
    )
    // This workspace's board, or the one in the project's original checkout.
    for (const workspace of [here, original]) {
      const path = workspace && findBoard(workspace.path)
      if (workspace && path) {
        await reset()
        if (workspace.id !== here.id) {
          await orca.host.call('workspace.open', { workspaceId: workspace.id })
        }
        await orca.host.call('editor.open', { workspaceId: workspace.id, path })
        return undefined
      }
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
