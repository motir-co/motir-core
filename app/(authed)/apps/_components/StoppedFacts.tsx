import { useFormatter, useTranslations } from 'next-intl';

/** What a stopped build finished, what it cost and who stopped it, from the reading's own
 *  values. Only the person is left out when the reading names nobody. */
export function StoppedFacts({
  finished,
  creditsSpent,
  stoppedByName,
}: {
  /** The names of the stages that finished, in order and in the reader's language. */
  finished: string[];
  creditsSpent: number | null;
  stoppedByName: string | null;
}) {
  const t = useTranslations('apps.stop');
  const format = useFormatter();
  return (
    <>
      <p className="break-words">
        {finished.length > 0
          ? t('stoppedFinished', { stages: format.list(finished, { type: 'conjunction' }) })
          : t('stoppedFinishedNone')}
      </p>
      <p className="break-words">
        {creditsSpent === null
          ? t('stoppedCostUnknown')
          : t('stoppedCost', { credits: creditsSpent })}
      </p>
      {stoppedByName ? (
        <p className="break-words">{t('stoppedBy', { name: stoppedByName })}</p>
      ) : null}
    </>
  );
}
