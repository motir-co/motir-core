// The Project type room's title and lede — the same settings header markup the
// Production room uses, shared by the page and its not-found state.
export function ProjectTypeHeader({ title, lede }: { title: string; lede: string }) {
  return (
    <header className="flex flex-col gap-1">
      <h1 className="font-serif text-3xl font-semibold text-(--el-text)">{title}</h1>
      <p className="font-sans text-sm text-(--el-text-secondary)">{lede}</p>
    </header>
  );
}
