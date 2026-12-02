'use client';
import { useTranslations } from '../i18n/provider';
import { useEffect, useState } from 'react';
import { CircleAlert, CircleCheck, RefreshCw } from 'lucide-react';
import { api, type Profile } from '../lib/api';
import { Button } from './ui/button';

interface Reach {
  type?: string;
  username?: string;
  present?: boolean;
  admin?: boolean;
  privacyOff?: boolean;
  receivesAll?: boolean;
  error?: string;
}

/** Whether Telegram delivers every group message to the bot, and how to fix it if not. */
export function GroupReach({ profile }: { profile: Profile }) {
  const t = useTranslations();
  const [reach, setReach] = useState<Reach>();
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let live = true;
    setReach(undefined);
    api<Reach>(
      '/v1/admin/profiles/' +
        profile.bot +
        '/' +
        encodeURIComponent(profile.chatId) +
        '/telegram-reach',
    )
      .then((value) => live && setReach(value))
      .catch(
        (error) =>
          live && setReach({ error: error instanceof Error ? error.message : t('No disponible.') }),
      );
    return () => {
      live = false;
    };
  }, [profile.bot, profile.chatId, version, t]);
  const kind =
    reach?.type === 'supergroup' ? t('Supergrupo') : reach?.type === 'group' ? t('Grupo') : '';
  const ok = !!reach?.receivesAll;
  return (
    <div
      className="group-reach"
      data-state={!reach ? 'loading' : ok ? 'ok' : 'warning'}
      role="status"
    >
      {reach && (ok ? <CircleCheck aria-hidden="true" /> : <CircleAlert aria-hidden="true" />)}
      <p>
        {!reach
          ? t('Comprobando qué mensajes recibe el bot…')
          : reach.error
            ? reach.error
            : !reach.present
              ? t('El bot no es miembro de este grupo en Telegram.')
              : ok
                ? `${kind}: ${t('el bot recibe todos los mensajes del grupo')}${reach.admin ? ` (${t('es administrador')})` : ''}.`
                : `${kind}: ${t('el bot solo recibe menciones, respuestas a sus mensajes y comandos, aunque desactives la opción anterior. Hazlo administrador del grupo o desactiva el modo privacidad en @BotFather (/setprivacy) y vuelve a añadirlo al grupo.')}`}
      </p>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        onClick={() => setVersion((v) => v + 1)}
        tooltip={t('Volver a comprobar')}
      >
        <RefreshCw />
      </Button>
    </div>
  );
}
