import laravel from '../../images/laravel.svg';

interface Props {
  laravelVersion: string;
}

export default function Welcome({ laravelVersion }: Props) {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center gap-4 bg-white text-[#706f6c]">
      <h1 className="text-xl font-medium text-[#1b1b18]">Adaptive management</h1>
      <img
        src={laravel}
        alt="Laravel"
        title={`Laravel for Rust v${laravelVersion}`}
        className="h-6 w-auto opacity-65"
      />
    </div>
  );
}
