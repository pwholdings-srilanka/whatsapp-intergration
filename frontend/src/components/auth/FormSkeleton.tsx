/** Static fallback while the browser-only sign-in form loads. */
export function FormSkeleton() {
  return (
    <div aria-hidden="true" className="space-y-4">
      <span className="block size-11 rounded-full bg-divider" />
      <span className="block h-7 w-1/2 rounded bg-divider" />
      <span className="block h-4 w-3/4 rounded bg-divider" />
      <span className="block h-12 rounded bg-divider" />
      <span className="block h-11 rounded bg-divider" />
    </div>
  );
}
