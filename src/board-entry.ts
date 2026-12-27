// The status bar item and the palette command that open the board of the project or bot in front.
import { readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { setLang, t } from './lang'
import { isLocal } from './sources'

export const OPEN_COMMAND = 'board.open'
export const ITEM = 'open-board'
export const BOARD_FILE = 'board.taskboard'
const SUFFIX = '.taskboard'
/** A second press within this long creates the board the first press offered. */
export const CONFIRM_MS = 10_000
const LABEL = 'Task Docs'
/** The source the owner chose last, in any project; used only when nothing is in front. */
export const LAST = 'last'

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

  /** Opens the board file in its tab, in front; only another checkout of the same project is shown first. */
  async function openBoardFile(workspaceId: string, path: string, switching: boolean): Promise<void> {
    if (switching) {
      await orca.host.call('workspace.open', { workspaceId })
    }
    await orca.host.call('editor.open', { workspaceId, path })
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
    // This workspace's board, or the one in the project's original checkout. Never a board of
    // another project or bot: the button is about the place in front.
    for (const workspace of own) {
      const path = findBoard(workspace.path)
      if (path) {
        await reset()
        await openBoardFile(workspace.id, path, workspace.id !== here!.id)
        return undefined
      }
    }
    if (!here) {
      await reset()
      return t(
        'Orca did not say which project or bot is in front. Click inside it, then press Task Docs again.',
        'Orca가 앞에 있는 프로젝트나 봇을 알려 주지 않았습니다. 그 안을 한 번 클릭한 다음 Task Docs를 다시 누르세요.'
      )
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
