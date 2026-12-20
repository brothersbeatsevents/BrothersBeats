export default function EventTerms({ terms }: { terms?: string }) {
  if (!terms?.trim()) return null;
  return (
    <section className="space-y-2 text-sm text-bb-text-secondary">
      <h2 className="font-display font-bold text-lg text-bb-text">Event terms and conditions</h2>
      <p className="whitespace-pre-line break-words">{terms}</p>
      <a href="/terms" target="_blank" rel="noopener noreferrer" className="inline-block text-bb-gold underline">
        Brothers Beats Terms of Service
      </a>
    </section>
  );
}
