'use client';
import { useTranslations } from '../i18n/provider';
import { useCallback, useEffect, useState } from 'react';
import { ExternalLink, RefreshCw } from 'lucide-react';
import { api, type Profile } from '../lib/api';
import { adminPath } from '../lib/admin-path';
import { notifyError } from '../lib/notifications';
import { Button } from './ui/button';

/**
 * The chat's shared expense ledger, edited in the same page that chat links open. The admin
 * session mints a short-lived editor token for it.
 */
export function ProfileExpenses({ profile, active }: { profile: Profile; active: boolean }) {
  const t = useTranslations();
  const [url, setUrl] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const path =
    '/v1/admin/profiles/' +
    profile.bot +
    '/' +
    encodeURIComponent(profile.chatId) +
    '/expenses/link';
  const open = useCallback(() => {
    setBusy(true);
    api<{ token: string }>(path, 'POST')
      .then((link) => setUrl(adminPath('/cuentas/') + '#' + link.token))
      .catch((error) =>
        notifyError(error instanceof Error ? error.message : t('No se pudieron cargar.')),
      )
      .finally(() => setBusy(false));
  }, [path, t]);
  useEffect(() => {
    if (active && !url) open();
  }, [active, url, open]);
  return (
    <section className="settings-section profile-expenses">
      <div className="profile-expenses-header">
        <h3>{t('Cuentas')}</h3>
        <div className="profile-expenses-actions">
          <Button
            type="button"
            variant="outline"
            size="icon"
            disabled={busy || !url}
            onClick={() => setReload((value) => value + 1)}
            tooltip={t('Recargar cuentas')}
          >
            <RefreshCw />
          </Button>
          <Button
            type="button"
            variant="outline"
            size="icon"
            disabled={!url}
            onClick={() => url && window.open(url, '_blank', 'noopener,noreferrer')}
            tooltip={t('Abrir en una pestaña nueva')}
          >
            <ExternalLink />
          </Button>
        </div>
      </div>
      <p>
        {t(
          'Gastos compartidos de este chat. Edítalos aquí o desde el chat; cada moneda se salda por separado. Los enlaces que crea el asistente abren este mismo editor.',
        )}
      </p>
      {url ? (
        <iframe
          key={reload}
          className="profile-expenses-frame"
          src={url}
          title={t('Cuentas')}
          referrerPolicy="no-referrer"
        />
      ) : (
        <p className="settings-help">{t('Cargando…')}</p>
      )}
    </section>
  );
}
