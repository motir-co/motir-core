import { getTranslations } from 'next-intl/server';
import { BrandMark } from '@/components/brand/BrandMark';

/**
 * The Motir logo at the top of the auth card, drawn WITHOUT a link (Story
 * MOTIR-12632 · Subtask MOTIR-12647, design
 * `design/auth/sign-in--gateway-arrival.mock.html`).
 *
 * A person from Motir Gateway's website who pressed the frame's linked logo
 * would land on Motir's front page and then on a plain sign-in, with the
 * gateway's request gone, so signing in would take them to the tracker instead.
 * Sign-in and sign-up draw this in front of their card whenever they show the
 * gateway look, and `app/(auth)/layout.tsx` hides its own linked logo when the
 * card holds this marker. Same lockup, size, label and alignment as the linked
 * one, so nothing moves.
 *
 * ⚠️ NOT `data-brand-lockup`: the frame's rules hide that one, and they would
 * hide this too.
 */
export async function UnlinkedLogo() {
  const t = await getTranslations('auth');
  return (
    <div data-auth-unlinked-logo="" className="self-start">
      <BrandMark size={28} label={t('brand')} />
    </div>
  );
}
