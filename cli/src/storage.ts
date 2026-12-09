/**
 * The CLI's one store file, a JSON map written atomically. It serves the CLI's own records as an
 * `IStorageAdapter` and front-core's engine stores as a `DatabaseBackend`; their keys do not overlap.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import {
  openDatabase,
  selectRange,
  type Database,
  type DatabaseBackend,
  type IStorageAdapter,
  type Op,
  type RangeOptions,
} from "./frontCore.ts"

export class FileStorageAdapter implements IStorageAdapter, DatabaseBackend {
  private map: Record<string, string>
  private database: Database | undefined

  constructor(private readonly path: string) {
    this.map = existsSync(path)
      ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, string>)
      : {}
  }

  async getItem(key: string): Promise<string | null> {
    return this.map[key] ?? null
  }

  async setItem(key: string, value: string): Promise<void> {
    this.map[key] = value
    this.flush()
  }

  async removeItem(key: string): Promise<void> {
    delete this.map[key]
    this.flush()
  }

  async clear(): Promise<void> {
    this.map = {}
    this.flush()
  }

  keys(): string[] {
    return Object.keys(this.map)
  }

  async get(key: string): Promise<string | undefined> {
    return this.map[key]
  }

  async getMany(keys: readonly string[]): Promise<(string | undefined)[]> {
    return keys.map((key) => this.map[key])
  }

  async range(prefix: string, opts?: RangeOptions): Promise<[string, string][]> {
    return selectRange(Object.entries(this.map), prefix, opts)
  }

  async apply(ops: readonly Op[]): Promise<void> {
    for (const [key, value] of ops) {
      if (value === null) delete this.map[key]
      else this.map[key] = value
    }
    this.flush()
  }

  /** The engine's view of this file: one serialized writer, its commits all or nothing. */
  db(): Database {
    this.database ??= openDatabase(this)
    return this.database
  }

  private flush(): void {
    mkdirSync(dirname(this.path), { recursive: true })
    const tmp = `${this.path}.tmp`
    writeFileSync(tmp, JSON.stringify(this.map, null, 2))
    renameSync(tmp, this.path)
  }
}
