// Copied unchanged into native game templates. Keep this file type-only and self-contained.
type ObjectKey<S> = { [K in keyof S]: S[K] extends object ? K : never }[keyof S] & string;
type Contact<S> = { name: string; count?: number } & (
  | { listen(notify: () => void): void; inside?: never }
  | { inside(state: S): boolean; listen?: never }
);

// The template owns the source, the SDK supplies count and run only during a physics tick.
export type NativeScene<T extends { observe(state: never): unknown }, S = Parameters<T['observe']>[0]> = T & {
  contact?: Contact<S>;
  motion?: {
    key: ObjectKey<S>;
    run?<U extends object>(previous: U, sample: () => U): U;
  };
  afterSolve?(state: S): Partial<Pick<S, ObjectKey<S>>>;
};
