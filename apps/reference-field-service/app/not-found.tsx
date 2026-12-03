import Link from 'next/link';

export default function NotFound() {
  return (
    <main className="mx-auto max-w-xl px-4 py-16 text-center">
      <h1 className="text-2xl font-semibold">Not found</h1>
      <p className="mt-2 text-slate-600">This page doesn’t exist or you don’t have access to it.</p>
      <Link href="/jobs" className="mt-6 inline-block text-blue-800 hover:underline">
        Back to jobs
      </Link>
    </main>
  );
}
