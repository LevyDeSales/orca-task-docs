// Every place a board can be shown from: the projects' workspaces, and the folders of Orca's bots.
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, sep } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { COLUMNS_FILE } from './store'

export const BOT = 'bot:'

export type Workspace = { id: string; name: string; projectId?: string | null; path: string; hostId: string | null }
export type Source = {
  /** A workspace id, or `bot:` and the bot's folder name. */
  id: string
  kind: 'project' | 'bot'
  label: string
  path: string
  projectId?: string | null
  /** The checkout the project was added with. */
  original: boolean
  /** Has a tasks folder with something a board shows in it. */
  board: boolean
}

export const isLocal = (hostId: string | null) => hostId === null || hostId === 'local'

function isFolder(path: string): boolean {
  try {
    return lstatSync(path).isDirectory()
  } catch {
    return false
  }
}

export const hasTasks = (root: string) => isFolder(join(root, 'tasks'))

/** Not any folder named tasks: one with a main task in it, or columns of its own. */
function hasBoard(root: string): boolean {
  const tasks = join(root, 'tasks')
  if (!isFolder(tasks)) {
    return false
  }
  try {
    return existsSync(join(tasks, COLUMNS_FILE)) ||
      readdirSync(tasks, { withFileTypes: true }).some((entry) => entry.isDirectory() && /^T\d{1,6}$/.test(entry.name))
  } catch {
    return false
  }
}

/** Orca keeps each bot in a folder of its own, which is not a workspace. */
function bots(): Source[] {
  const home = join(homedir(), '.orca', 'bots')
  let folders: string[]
  try {
    folders = readdirSync(home, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    return []
  }
  return folders.flatMap((folder) => {
    const path = join(home, folder)
    if (!hasBoard(path)) {
      return []
    }
    let label = folder
    try {
      const { name } = JSON.parse(readFileSync(join(path, 'bot.json'), 'utf8')) as { name?: unknown }
      if (typeof name === 'string' && name.trim()) {
        label = name.trim()
      }
    } catch {
      // The folder name will do.
    }
    return [{ id: BOT + folder, kind: 'bot' as const, label, path, original: true, board: true }]
  })
}

/** Inside `~/.orca/bots`, where Orca keeps its bots. */
export function isBotFolder(path: string): boolean {
  const home = join(homedir(), '.orca', 'bots')
  return path === home || path.startsWith(home + sep)
}

/** `workspaces` are the local ones; `all` includes those on other hosts. */
export type Found = { sources: Source[]; workspaces: Workspace[]; all: Workspace[] }

/**
 * The boards there are, projects first, then bots, each by name. A project's original checkout is
 * listed even without a board, so that the current project can always be chosen.
 */
export async function findSources(orca: Pick<OrcaWorkerApi, 'host'>): Promise<Found> {
  const [{ workspaces }, { projects }] = await Promise.all([
    orca.host.call('workspace.list'),
    orca.host.call('project.list')
  ])
  const local = workspaces.filter((row) => isLocal(row.hostId))
  // A bot's folder can also be a workspace of its own: it is listed once, as the bot.
  const sources = local.flatMap((row): Source[] => {
    if (isBotFolder(row.path)) {
      return []
    }
    const project = projects.find((candidate) => candidate.id === row.projectId && isLocal(candidate.hostId))
    const original = !project || row.path === project.path
    const board = hasBoard(row.path)
    if (!board && !(project && original)) {
      return []
    }
    const label = !project ? row.name : original ? project.name : `${project.name} · ${row.name}`
    return [{ id: row.id, kind: 'project', label, path: row.path, projectId: row.projectId, original, board }]
  })
  const byName = (a: Source, b: Source) => a.label.localeCompare(b.label, undefined, { numeric: true })
  return { sources: [...sources.sort(byName), ...bots().sort(byName)], workspaces: local, all: workspaces }
}
