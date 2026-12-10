declare module 'node:fs' {
  export function readFileSync(path: string): Uint8Array;
  export function readFileSync(path: string, encoding: 'utf8' | 'utf-8'): string;
  const fs: {
    readFileSync: typeof readFileSync;
  };
  export default fs;
}

declare module 'node:module' {
  export interface RequireFn {
    (id: string): unknown;
    resolve(id: string): string;
  }
  export function createRequire(filename: string): RequireFn;
}

declare module 'node:path' {
  export function dirname(p: string): string;
  export function resolve(...paths: string[]): string;
  const path: {
    dirname: typeof dirname;
    resolve: typeof resolve;
  };
  export default path;
}
