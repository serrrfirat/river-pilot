import { useEffect, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import { backend } from '../../api';
import { Markdown } from '../../Markdown';
import { fetchWhenSubscribed } from '../../subscribed';
import type { DailyBlock, DailyPageView, Thread } from '../../types';
import { aboutItem, talkToChief } from '../data/askAbout';
import { chiefOf } from '../data/model';
import { useApp } from '../data/store';
import { Icon } from '../ui/icons';
import { CardTalk, TalkBox } from './CardTalk';

/** Pages read so far, so an item opened again shows at once and refreshes behind it. */
const read = new Map<string, DailyPageView>();

/** An item's page as last read, kept current while it shows; `failed` when it never could be. */
function useItemPage(id: string | undefined) {
  const [view, setView] = useState(() => (id ? read.get(id) : undefined));
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!id) return;
    let active = true;
    const load = () =>
      void backend<DailyPageView>('daily', { page: id }).then(
        (data) => {
          read.set(id, data);
          if (!active) return;
          setView(data);
          setFailed(false);
        },
        (error: unknown) => {
          console.debug('Daily item', error);
          if (active) setFailed(true);
        },
      );
    const stop = listen('river-pilot-daily', load);
    const resync = listen('river-pilot-resync', load);
    fetchWhenSubscribed([stop, resync], load, () => active);
    return () => {
      active = false;
      void stop.then((unlisten) => unlisten()).catch(() => {});
      void resync.then((unlisten) => unlisten()).catch(() => {});
    };
  }, [id]);
  return { view: view?.page.id === id ? view : undefined, failed };
}

/**
 * What a Daily item is about, opened under it: the few lines its page says,
 * the latest result, and the Chief of Staff to talk it over with.
 */
export function DailyItemCard({
  block,
  author,
  openPage,
}: {
  block: DailyBlock;
  author?: Thread;
  openPage(): void;
}) {
  const chief = useApp((state) => chiefOf(state.threads));
  const { view, failed } = useItemPage(block.page);
  const about = aboutItem(block, author?.title);
  const [asked, setAsked] = useState(false);
  const body = view?.page.body.trim();
  const result = view?.page.results.at(-1);
  const more = !!view && (view.page.results.length > 1 || view.files.length > 0);
  return (
    <div className="ic">
      {block.page && !view ? (
        failed ? (
          <p className="ic-what">Couldn’t read this just now.</p>
        ) : (
          <div className="ic-sk" aria-busy="true" aria-label="Reading this item">
            <i />
            <i />
          </div>
        )
      ) : (
        <>
          {body && (
            <div className="ic-what md-body">
              <Markdown text={body} threadId={author?.id} />
            </div>
          )}
          {result && (
            <div className="ic-now is-result">
              <Icon name="check" size={16} stroke={2.4} />
              <div className="md-body">
                <Markdown text={result.text} at={result.at} />
              </div>
            </div>
          )}
          {!body && !result && (
            <div className="ic-none">
              <p className="ic-what">Nothing more is written about this yet.</p>
              {chief && !asked && (
                <button
                  className="btn sm ring"
                  type="button"
                  onClick={() => {
                    setAsked(true);
                    talkToChief(
                      chief,
                      about,
                      block.checked
                        ? 'What was this about, and how did it end?'
                        : 'What is this about, and what can you do to help?',
                    ).catch(() => setAsked(false));
                  }}
                >
                  Ask what this is about
                </button>
              )}
            </div>
          )}
        </>
      )}
      <CardTalk about={about} />
      <TalkBox about={about} placeholder="Ask your Chief of Staff, or hand it over" />
      {more && (
        <button className="link ic-more" type="button" onClick={openPage}>
          Open its page
        </button>
      )}
    </div>
  );
}
