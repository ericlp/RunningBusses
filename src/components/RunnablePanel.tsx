import { useEffect, useMemo, useRef, useState } from 'react';
import { loadElevationProfiles, loadRunnableExtras } from '../data/routeExtras';
import { formatDistance, type Course } from '../domain/course';
import { buildCourseElevation, type CourseElevation } from '../domain/elevation';
import { formatKm } from '../domain/filter';
import { reviewRunnable, reviewRunnableLine, type RunnableReview, type UnavailableReason } from '../domain/runnable';
import type { Catalog, CatalogManifest, Line } from '../domain/types';
import { t, tn } from '../i18n';
import type { Key } from '../i18n/sv';
import { Icon } from './Icon';
import {
  canShareFile,
  downloadFile,
  makeRunnableGpxFile,
  makeRunnableTcxFile,
  sendShareFile,
  type FileMessage,
} from './shareFile';

interface Props {
  course?: Course;
  line?: Line;
  manifest: CatalogManifest | null;
  catalog: Catalog | null;
  onOverlay: (review: RunnableReview | null) => void;
  onViewOnMap?: (coords: [number, number][]) => void;
  onMessage: (message: string, tone: FileMessage['tone']) => void;
}

const reasonText = (reason: UnavailableReason): string => t(`runnable.reason.${reason}` as Key);

export function RunnablePanel({ course, line, manifest, catalog, onOverlay, onViewOnMap, onMessage }: Props) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [review, setReview] = useState<RunnableReview | null>(null);
  const [elevation, setElevation] = useState<CourseElevation | null>(null);
  const [storageError, setStorageError] = useState(false);
  const [sharing, setSharing] = useState(false);
  const requestId = useRef(0);
  const openRef = useRef(false);

  const name = course ? course.name : line ? line.label : '';
  const exportCourse = useMemo<Course | null>(() => {
    if (course) return course;
    if (!line) return null;
    return {
      id: `line:${line.key}`,
      name: line.label,
      status: 'NotCompleted',
      createdAt: '',
      updatedAt: '',
      completedAt: null,
      legs: [{ kind: 'line', line, reversed: false }],
    };
  }, [course, line]);

  const categories = useMemo(
    () =>
      course
        ? [...new Set(course.legs.flatMap((leg) => (leg.kind === 'line' ? [leg.line.category] : [])))]
        : line
          ? [line.category]
          : [],
    [course, line],
  );

  const file = useMemo(() => {
    if (!review?.coordinates || !exportCourse) return null;
    try {
      return makeRunnableGpxFile(exportCourse, review, elevation);
    } catch {
      return null;
    }
  }, [exportCourse, review, elevation]);

  const tcxFile = useMemo(() => {
    if (!review?.coordinates || !exportCourse) return null;
    try {
      return makeRunnableTcxFile(exportCourse, review, elevation);
    } catch {
      return null;
    }
  }, [exportCourse, review, elevation]);

  const previewCoords = useMemo(() => {
    if (!review) return null;
    if (review.coordinates) return review.coordinates;
    const coords = review.parts.flatMap((p) => (p.path.status === 'available' ? p.path.coordinates : []));
    return coords.length >= 2 ? coords : null;
  }, [review]);

  const shareSupported = useMemo(() => (file ? canShareFile(file) : false), [file]);
  const tcxShareSupported = useMemo(() => (tcxFile ? canShareFile(tcxFile) : false), [tcxFile]);

  const load = async () => {
    if (!manifest || !catalog) return;
    const id = ++requestId.current;
    setLoading(true);
    setError(false);
    setReview(null);
    onOverlay(null);
    try {
      const routeKeys = exportCourse
        ? [...new Set(exportCourse.legs.flatMap((leg) => (leg.kind === 'line' ? [leg.line.key] : [])))]
        : [];
      const [result, elevationOutcome] = await Promise.all([
        loadRunnableExtras(manifest, catalog, categories),
        exportCourse && routeKeys.length
          ? loadElevationProfiles(manifest, catalog, routeKeys)
              .then((res) => buildCourseElevation({ legs: exportCourse.legs }, res.profiles))
              .catch(() => null)
          : Promise.resolve(null),
      ]);
      if (requestId.current !== id) return;
      setStorageError(result.storageError);
      setElevation(elevationOutcome);
      const next = course
        ? await reviewRunnable(course, result.payloads)
        : line
          ? await reviewRunnableLine(line, false, result.payloads)
          : null;
      if (requestId.current !== id) return;
      if (next) {
        setReview(next);
        if (openRef.current) onOverlay(next);
      }
    } catch (reason) {
      if (requestId.current !== id) return;
      console.warn('Runnable route could not be loaded:', reason);
      setError(true);
    } finally {
      if (requestId.current === id) setLoading(false);
    }
  };

  useEffect(() => () => {
    requestId.current++;
    openRef.current = false;
    onOverlay(null);
  }, [onOverlay]);

  return (
    <section className="runnable-panel" aria-label={t('runnable.title', { name })}>
      <button
        className="chip"
        aria-expanded={open}
        onClick={() => {
          const next = !open;
          openRef.current = next;
          setOpen(next);
          if (next && !review && !loading && manifest && catalog) void load();
          if (!next) {
            requestId.current++;
            setLoading(false);
            onOverlay(null);
          } else if (review) onOverlay(review);
        }}
      >
        <Icon name="run" />
        {open ? t('runnable.hide') : t('runnable.show')}
      </button>

      {open && (
        <div className="runnable-body">
          {loading && <p className="muted" role="status">{t('runnable.loading')}</p>}
          {error && (
            <div role="alert">
              <p>{t('runnable.error')}</p>
              <button className="chip" onClick={() => void load()}>
                {t('runnable.retry')}
              </button>
            </div>
          )}
          {review && (
            <>
              {review.lengthM !== null ? (
                <p>
                  {t('runnable.ready', {
                    runnable: formatKm(review.lengthM),
                    reference: formatKm(review.referenceLengthM),
                  })}
                </p>
              ) : (
                <p className="gap" role="status">{t('runnable.blocked')}</p>
              )}
              {review.stopsTotal > 0 && (
                <p className="muted">
                  {t('runnable.stops', { passed: review.stopsPassed, total: review.stopsTotal })}
                  {review.missedStops.length > 0 && (
                    <> · {t('runnable.missedStops', { stops: review.missedStops.join(', ') })}</>
                  )}
                </p>
              )}
              <ul className="runnable-parts">
                {review.parts.map((part, i) => (
                  <li key={`${part.kind}-${i}`}>
                    <b>{part.kind === 'connector' ? t('runnable.connector', { label: part.label }) : part.label}</b>:{' '}
                    {part.path.status === 'available' ? (
                      <>
                        {part.kind === 'connector' ? formatDistance(part.lengthM ?? 0) : formatKm(part.lengthM ?? 0)}
                        {part.deviations.length > 0 && (
                          <span className="gap"> · {tn('runnable.deviations', part.deviations.length)}</span>
                        )}
                      </>
                    ) : (
                      <span className="gap">{reasonText(part.path.reason)}</span>
                    )}
                  </li>
                ))}
              </ul>
              {(file || (previewCoords && onViewOnMap)) && (
                <div className="actions">
                  {previewCoords && onViewOnMap && (
                    <button className="chip" onClick={() => onViewOnMap(previewCoords)}>
                      {t('runnable.showOnMap')}
                    </button>
                  )}
                  {file && shareSupported && (
                    <button
                      className="chip"
                      disabled={sharing}
                      onClick={() => {
                        setSharing(true);
                        void sendShareFile(file, name)
                          .then((message) => {
                            if (message) onMessage(message.text, message.tone);
                          })
                          .finally(() => setSharing(false));
                      }}
                    >
                      <Icon name="share" />
                      {t('runnable.share')}
                    </button>
                  )}
                  {file && (
                    <button
                      className="chip"
                      onClick={() => {
                        try {
                          downloadFile(file);
                          onMessage(t('fileShare.downloadStarted'), 'info');
                        } catch (err) {
                          console.warn('Runnable GPX download failed:', err);
                          onMessage(t('fileShare.downloadFailed'), 'error');
                        }
                      }}
                    >
                      <Icon name="download" />
                      {t('runnable.download')}
                    </button>
                  )}
                  {tcxFile && tcxShareSupported && (
                    <button
                      className="chip"
                      disabled={sharing}
                      onClick={() => {
                        setSharing(true);
                        void sendShareFile(tcxFile, name)
                          .then((message) => {
                            if (message) onMessage(message.text, message.tone);
                          })
                          .finally(() => setSharing(false));
                      }}
                    >
                      <Icon name="share" />
                      {t('runnable.shareTcx')}
                    </button>
                  )}
                  {tcxFile && (
                    <button
                      className="chip"
                      onClick={() => {
                        try {
                          downloadFile(tcxFile);
                          onMessage(t('fileShare.downloadStarted'), 'info');
                        } catch (err) {
                          console.warn('Runnable TCX download failed:', err);
                          onMessage(t('fileShare.downloadFailed'), 'error');
                        }
                      }}
                    >
                      <Icon name="download" />
                      {t('runnable.downloadTcx')}
                    </button>
                  )}
                  {file && (
                    <a className="chip" href="https://gpx.studio/app" target="_blank" rel="noreferrer">
                      {t('runnable.editExternal')}
                    </a>
                  )}
                </div>
              )}
              {storageError && <p className="muted" role="status">{t('runnable.storageError')}</p>}
              <p className="muted">{t('runnable.notice')}</p>
            </>
          )}
        </div>
      )}
    </section>
  );
}
