import { SpeechCoachExperience } from "./components/speech-coach";

export default function Home() {
  return (
    <main className="min-h-screen bg-zinc-50 px-6 py-12 font-sans dark:bg-black">
      <div className="mx-auto max-w-4xl">
        <h1 className="mb-10 text-center text-4xl font-bold text-zinc-900 dark:text-zinc-50">
          Speech rehearsal
        </h1>
        <SpeechCoachExperience />
      </div>
    </main>
  );
}
