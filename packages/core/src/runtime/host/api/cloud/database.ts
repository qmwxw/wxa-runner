/**
 * 云开发数据库的本地实现：内存集合、Where / OrderBy / Limit / Skip / Field 链式查询、
 * add/update/set/remove/count 和本地 watch。只用于测试，不连接真实 CloudBase。
 */

type Doc = Record<string, any>;
type Condition = Record<string, any> | CloudCommand;

export interface CloudCommand {
  __wxaCloudCommand: true;
  op: string;
  value?: unknown;
}

export interface WatchChange {
  dataType: 'add' | 'update' | 'remove';
  docId: string;
  doc: Doc | null;
  queueType: 'enqueue';
}

interface WatchOptions {
  onChange?: (snapshot: { docChanges: WatchChange[]; type: string; docs: Doc[] }) => void;
  onError?: (error: unknown) => void;
}

interface CallbackOptions<T> {
  success?: (result: T) => void;
  fail?: (error: CloudError) => void;
  complete?: (result: T | CloudError) => void;
}

interface CollectionState {
  docs: Map<string, Doc>;
  watchers: Set<WatchOptions>;
}

interface QueryState {
  filter: Condition | null;
  docId: string | null;
  order: Array<{ field: string; direction: 'asc' | 'desc' }>;
  limit: number | null;
  skip: number;
  projection: Record<string, boolean> | null;
}

export class CloudError extends Error {
  errCode: number;
  errMsg: string;

  constructor(message: string, errCode = -1) {
    super(message);
    this.name = 'CloudError';
    this.errCode = errCode;
    this.errMsg = message;
  }
}

export class Command {
  eq(value: unknown): CloudCommand { return command('eq', value); }
  neq(value: unknown): CloudCommand { return command('neq', value); }
  gt(value: unknown): CloudCommand { return command('gt', value); }
  gte(value: unknown): CloudCommand { return command('gte', value); }
  lt(value: unknown): CloudCommand { return command('lt', value); }
  lte(value: unknown): CloudCommand { return command('lte', value); }
  in(values: unknown[]): CloudCommand { return command('in', values); }
  nin(values: unknown[]): CloudCommand { return command('nin', values); }
  exists(value: boolean): CloudCommand { return command('exists', value); }
  size(value: number): CloudCommand { return command('size', value); }
  all(values: unknown[]): CloudCommand { return command('all', values); }
  elemMatch(condition: Condition): CloudCommand { return command('elemMatch', condition); }
  regex(expression: string | RegExp, options?: string): CloudCommand { return command('regex', { expression: String(expression), options }); }
  and(...conditions: Array<Condition | Condition[]>): CloudCommand { return command('and', conditions.flat()); }
  or(...conditions: Array<Condition | Condition[]>): CloudCommand { return command('or', conditions.flat()); }
  not(condition: Condition): CloudCommand { return command('not', condition); }

  // 更新指令
  inc(value: number): CloudCommand { return command('inc', value); }
  mul(value: number): CloudCommand { return command('mul', value); }
  remove(): CloudCommand { return command('remove'); }
  push(value: unknown): CloudCommand { return command('push', value); }
  pop(): CloudCommand { return command('pop'); }
  shift(): CloudCommand { return command('shift'); }
  unshift(value: unknown): CloudCommand { return command('unshift', value); }
  set(value: unknown): CloudCommand { return command('set', value); }
  min(value: unknown): CloudCommand { return command('min', value); }
  max(value: unknown): CloudCommand { return command('max', value); }
}

function command(op: string, value?: unknown): CloudCommand {
  return { __wxaCloudCommand: true, op, value };
}

function isCommand(value: unknown): value is CloudCommand {
  return !!value && typeof value === 'object' && (value as CloudCommand).__wxaCloudCommand === true;
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return Object.prototype.toString.call(value) === '[object Object]';
}

function clone<T>(value: T): T {
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value);
    } catch {
      // 函数、Symbol 等不能 structuredClone，退回 JSON
    }
  }
  if (value === undefined) return value;
  return JSON.parse(JSON.stringify(value)) as T;
}

function getPath(target: Doc, path: string): unknown {
  let current: any = target;
  for (const part of path.split('.')) {
    if (current == null || typeof current !== 'object') return undefined;
    current = current[part];
  }
  return current;
}

function setPath(target: Doc, path: string, value: unknown): void {
  const parts = path.split('.');
  let current: any = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    if (!isPlainObject(current[part]) && !Array.isArray(current[part])) current[part] = {};
    current = current[part];
  }
  current[parts[parts.length - 1]] = value;
}

function removePath(target: Doc, path: string): void {
  const parts = path.split('.');
  let current: any = target;
  for (let i = 0; i < parts.length - 1; i++) {
    current = current?.[parts[i]];
    if (current == null || typeof current !== 'object') return;
  }
  if (current && typeof current === 'object') delete current[parts[parts.length - 1]];
}

function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, index) => equal(item, b[index]));
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...keys].every(key => equal(a[key], b[key]));
  }
  return false;
}

function matchValue(value: unknown, condition: unknown): boolean {
  if (isCommand(condition)) return matchCommand(value, condition);
  if (isPlainObject(condition) && !Array.isArray(condition)) {
    if (!isPlainObject(value)) return false;
    return Object.entries(condition).every(([key, expected]) => matchValue(value[key], expected));
  }
  return equal(value, condition);
}

function matchCommand(value: unknown, commandValue: CloudCommand): boolean {
  switch (commandValue.op) {
    case 'eq': return equal(value, commandValue.value);
    case 'neq': return !equal(value, commandValue.value);
    case 'gt': return compare(value, commandValue.value) > 0;
    case 'gte': return compare(value, commandValue.value) >= 0;
    case 'lt': return compare(value, commandValue.value) < 0;
    case 'lte': return compare(value, commandValue.value) <= 0;
    case 'in': return Array.isArray(commandValue.value) && commandValue.value.some(item => equal(value, item));
    case 'nin': return Array.isArray(commandValue.value) && !commandValue.value.some(item => equal(value, item));
    case 'exists': return commandValue.value ? value !== undefined : value === undefined;
    case 'size': return Array.isArray(value) && value.length === commandValue.value;
    case 'all': return Array.isArray(value) && Array.isArray(commandValue.value) && commandValue.value.every(item => value.some(current => equal(current, item)));
    case 'elemMatch': return Array.isArray(value) && value.some(item => matchDoc(item, commandValue.value as Condition));
    case 'regex': {
      const { expression, options } = commandValue.value as { expression: string; options?: string };
      return typeof value === 'string' && new RegExp(expression, options).test(value);
    }
    case 'and': return Array.isArray(commandValue.value) && commandValue.value.every(condition => matchValue(value, condition));
    case 'or': return Array.isArray(commandValue.value) && commandValue.value.some(condition => matchValue(value, condition));
    case 'not': return !matchValue(value, commandValue.value);
    default: return false;
  }
}

function compare(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === undefined || a === null) return -1;
  if (b === undefined || b === null) return 1;
  const left = a as any;
  const right = b as any;
  if (typeof left === 'number' && typeof right === 'number') return left - right;
  if (left instanceof Date && right instanceof Date) return left.getTime() - right.getTime();
  return String(left).localeCompare(String(right));
}

function matchDoc(doc: Doc, condition: Condition | null): boolean {
  if (!condition) return true;
  if (isCommand(condition)) return matchCommand(doc, condition);
  return Object.entries(condition).every(([key, expected]) => {
    if (key === '_id') return matchValue(doc._id, expected);
    return matchValue(getPath(doc, key), expected);
  });
}

/** 把更新数据应用到文档副本，支持 _.inc / _.push / _.remove 等常用指令 */
export function applyUpdate(doc: Doc, data: Record<string, unknown>): Doc {
  const next = clone(doc);
  for (const [key, value] of Object.entries(data)) {
    if (isCommand(value)) {
      const current = getPath(next, key);
      switch (value.op) {
        case 'inc': setPath(next, key, (Number(current) || 0) + Number(value.value || 0)); break;
        case 'mul': setPath(next, key, (Number(current) || 0) * Number(value.value || 0)); break;
        case 'remove': removePath(next, key); break;
        case 'push': setPath(next, key, [...(Array.isArray(current) ? current : []), value.value]); break;
        case 'pop': setPath(next, key, (Array.isArray(current) ? current : []).slice(0, -1)); break;
        case 'shift': setPath(next, key, (Array.isArray(current) ? current : []).slice(1)); break;
        case 'unshift': setPath(next, key, [value.value, ...(Array.isArray(current) ? current : [])]); break;
        case 'set': setPath(next, key, clone(value.value)); break;
        case 'min': setPath(next, key, current === undefined || compare(value.value, current) < 0 ? value.value : current); break;
        case 'max': setPath(next, key, current === undefined || compare(value.value, current) > 0 ? value.value : current); break;
        default: setPath(next, key, clone(value.value));
      }
    } else {
      setPath(next, key, clone(value));
    }
  }
  return next;
}

function makeId(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

export class CloudDatabase {
  private readonly command = new Command();

  constructor(private readonly collections: Map<string, CollectionState>) {}

  collection(name: string): Collection {
    if (!name || typeof name !== 'string') throw new CloudError('collection 名称不能为空');
    if (!this.collections.has(name)) this.collections.set(name, { docs: new Map(), watchers: new Set() });
    return new Collection(this.collections.get(name)!, name);
  }

  get commandApi(): Command {
    return this.command;
  }

  serverDate(): Date {
    return new Date();
  }
}

export class Query {
  protected readonly currentState: QueryState;

  constructor(
    protected readonly state: CollectionState,
    readonly name: string,
    stateValue: QueryState
  ) {
    this.currentState = stateValue;
  }

  where(condition: Condition): Query {
    if (!isPlainObject(condition)) throw new CloudError('where 需要对象');
    return this.next({ filter: condition, docId: null });
  }

  orderBy(field: string, direction: 'asc' | 'desc' = 'asc'): Query {
    return this.next({ order: [...this.currentState.order, { field, direction: direction === 'desc' ? 'desc' : 'asc' }] });
  }

  limit(value: number): Query {
    return this.next({ limit: value });
  }

  skip(value: number): Query {
    return this.next({ skip: value });
  }

  field(projection: Record<string, boolean>): Query {
    return this.next({ projection });
  }

  get(options?: CallbackOptions<any>): Promise<any> {
    return finish(this.getInternal(), options, 'collection.get');
  }

  count(options?: CallbackOptions<any>): Promise<any> {
    return finish(this.getInternal().then(result => ({
      total: Array.isArray(result.data) ? result.data.length : result.data ? 1 : 0,
      errMsg: 'collection.count:ok'
    })), options, 'collection.count');
  }

  update(options: { data: Record<string, unknown> } & CallbackOptions<any>): Promise<any> {
    return finish(this.updateInternal(options?.data || {}), options, 'collection.update');
  }

  set(options: { data: Record<string, unknown> } & CallbackOptions<any>): Promise<any> {
    return finish(this.setInternal(options?.data || {}), options, 'collection.set');
  }

  remove(options?: CallbackOptions<any>): Promise<any> {
    return finish(this.removeInternal(), options, 'collection.remove');
  }

  watch(options: WatchOptions & { onChange?: WatchOptions['onChange'] }): { close(): void } {
    const watcher: WatchOptions = { onChange: options?.onChange, onError: options?.onError };
    this.state.watchers.add(watcher);
    // 和真实 watch 一样先给一次初始快照
    queueMicrotask(() => {
      try {
        watcher.onChange?.({
          docChanges: [],
          type: 'init',
          docs: this.snapshot().map(clone)
        });
      } catch (error) {
        watcher.onError?.(error);
      }
    });
    return { close: () => void this.state.watchers.delete(watcher) };
  }

  private next(patch: Partial<QueryState>): Query {
    return new Query(this.state, this.name, { ...this.currentState, ...patch });
  }

  private matches(): Doc[] {
    let docs = [...this.state.docs.values()];
    if (this.currentState.docId !== null) {
      const doc = this.state.docs.get(this.currentState.docId);
      docs = doc ? [doc] : [];
    } else if (this.currentState.filter) {
      docs = docs.filter(doc => matchDoc(doc, this.currentState.filter));
    }
    for (const { field, direction } of this.currentState.order) {
      docs = [...docs].sort((a, b) => (direction === 'desc' ? -1 : 1) * compare(getPath(a, field), getPath(b, field)));
    }
    const skip = Math.max(0, Number(this.currentState.skip) || 0);
    const limit = this.currentState.limit === null ? docs.length : Math.max(0, Number(this.currentState.limit) || 0);
    return docs.slice(skip, skip + limit);
  }

  private snapshot(): Doc[] {
    const save = this.currentState.limit;
    const docs = this.currentState.docId !== null ? this.matches() : [...this.state.docs.values()];
    void save;
    return docs;
  }

  private async getInternal(): Promise<any> {
    let docs = this.matches().map(clone);
    if (this.currentState.projection) {
      const projection = this.currentState.projection;
      docs = docs.map(doc => {
        const result: Doc = {};
        for (const [key, include] of Object.entries(projection)) {
          if (include && getPath(doc, key) !== undefined) setPath(result, key, getPath(doc, key));
        }
        if (projection._id !== false && doc._id !== undefined) result._id = doc._id;
        return result;
      });
    }
    if (this.currentState.docId !== null) return { data: docs[0] ?? null, errMsg: 'document.get:ok' };
    return { data: docs, errMsg: 'collection.get:ok' };
  }

  private async updateInternal(data: Record<string, unknown>): Promise<any> {
    if (!isPlainObject(data)) throw new CloudError('update 需要 data 对象');
    const targets = this.matches();
    for (const doc of targets) {
      const next = applyUpdate(doc, data);
      this.state.docs.set(String(doc._id), next);
      this.emitChange('update', String(doc._id), next);
    }
    return { stats: { updated: targets.length }, errMsg: 'collection.update:ok' };
  }

  private async setInternal(data: Record<string, unknown>): Promise<any> {
    if (!isPlainObject(data)) throw new CloudError('set 需要 data 对象');
    if (this.currentState.docId !== null) {
      const id = this.currentState.docId;
      const exists = this.state.docs.has(id);
      const next = { ...clone(data), _id: id };
      this.state.docs.set(id, next);
      this.emitChange(exists ? 'update' : 'add', id, next);
      return { stats: { updated: exists ? 1 : 0, created: exists ? 0 : 1 }, errMsg: 'document.set:ok' };
    }
    const targets = this.matches();
    for (const doc of targets) {
      const next = { ...clone(data), _id: doc._id };
      this.state.docs.set(String(doc._id), next);
      this.emitChange('update', String(doc._id), next);
    }
    return { stats: { updated: targets.length }, errMsg: 'collection.set:ok' };
  }

  private async removeInternal(): Promise<any> {
    const targets = this.matches();
    for (const doc of targets) this.state.docs.delete(String(doc._id));
    for (const doc of targets) this.emitChange('remove', String(doc._id), null);
    return { stats: { removed: targets.length }, errMsg: 'collection.remove:ok' };
  }

  private emitChange(dataType: WatchChange['dataType'], docId: string, doc: Doc | null): void {
    for (const watcher of this.state.watchers) {
      try {
        watcher.onChange?.({
          docChanges: [{ dataType, docId, doc: doc ? clone(doc) : null, queueType: 'enqueue' }],
          type: 'update',
          docs: [...this.state.docs.values()].map(clone)
        });
      } catch (error) {
        watcher.onError?.(error);
      }
    }
  }
}

export class Collection extends Query {
  constructor(state: CollectionState, name: string) {
    super(state, name, { filter: null, docId: null, order: [], limit: null, skip: 0, projection: null });
  }

  doc(id: string): Query {
    if (typeof id !== 'string' || !id) throw new CloudError('doc 的 id 不能为空');
    return new Query(this.state, this.name, { ...this.currentState, docId: id });
  }

  add(options: { data: Record<string, unknown> } & CallbackOptions<any>): Promise<any> {
    return finish(this.addInternal(options?.data || {}), options, 'collection.add');
  }

  async addInternal(input: Doc): Promise<any> {
    if (!isPlainObject(input)) throw new CloudError('collection.add 需要 data 对象');
    const doc = clone(input);
    const id = typeof doc._id === 'string' && doc._id ? doc._id : makeId();
    if (this.state.docs.has(id)) throw new CloudError(`_id 已存在：${id}`);
    doc._id = id;
    this.state.docs.set(id, doc);
    this.notify({ dataType: 'add', docId: id, doc: clone(doc) });
    return { _id: id, errMsg: 'collection.add:ok' };
  }

  private notify(change: Omit<WatchChange, 'queueType'>): void {
    for (const watcher of this.state.watchers) {
      try {
        watcher.onChange?.({
          docChanges: [{ ...change, queueType: 'enqueue' }],
          type: 'init',
          docs: [...this.state.docs.values()].map(clone)
        });
      } catch (error) {
        watcher.onError?.(error);
      }
    }
  }
}


function finish<T>(promise: Promise<T>, options: CallbackOptions<T> | undefined, api: string): Promise<T> {
  const result = promise.catch(error => {
    const cloudError = error instanceof CloudError ? error : new CloudError(`${api}:fail ${(error as Error).message}`);
    throw cloudError;
  });
  if (options?.success || options?.fail || options?.complete) {
    // 传了回调的调用方通常不 await，挂一个空 catch 避免未处理的 rejection
    result.catch(() => undefined);
    result.then(
      value => {
        options.success?.(value);
        options.complete?.(value);
      },
      error => {
        options.fail?.(error);
        options.complete?.(error);
      }
    );
  }
  return result;
}