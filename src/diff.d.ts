declare module 'diff' {
  export interface Change {
    value: string;
    count?: number;
    added?: boolean;
    removed?: boolean;
  }

  export interface ArrayChange<T> {
    value: T[];
    count?: number;
    added?: boolean;
    removed?: boolean;
  }

  export function diffLines(
    oldStr: string,
    newStr: string,
    options?: {
      ignoreWhitespace?: boolean;
      newlineIsToken?: boolean;
      stripTrailingCr?: boolean;
      ignoreNewlineAtEof?: boolean;
    },
  ): Change[];

  export function diffArrays<T>(
    oldArr: readonly T[],
    newArr: readonly T[],
    options?: {
      comparator?: (left: T, right: T) => boolean;
    },
  ): ArrayChange<T>[];
}
