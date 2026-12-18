import Link from "next/link";
import AssistantPage from "../../assistant/page";

export default async function AskArgusModalPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  return (
    <div className="fixed inset-0 z-[60] flex justify-end bg-black/40">
      <Link href="/assistant?close=1" className="absolute inset-0" aria-label="Close Ask Argus" />
      <div className="relative h-full w-full max-w-2xl overflow-y-auto border-l border-line bg-bg shadow-2xl">
        <div className="sticky top-0 z-10 flex items-center justify-between border-b border-line bg-bg/90 px-4 py-2 backdrop-blur">
          <p className="text-sm font-semibold text-ink">Ask Argus</p>
          <Link href="/" className="text-xs text-soft hover:text-ink">Close</Link>
        </div>
        <AssistantPage searchParams={searchParams as any} />
      </div>
    </div>
  );
}