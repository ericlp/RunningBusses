import type { Course } from '../domain/course';
import type { CourseElevation } from '../domain/elevation';
import { courseToGpx, gpxFileName } from '../domain/gpx';
import { runnableFileName, runnableTcxFileName, runnableToGpx, runnableToTcx, type RunnableReview } from '../domain/runnable';
import { t } from '../i18n';

export interface FileMessage {
  text: string;
  tone: 'info' | 'error';
}

export const makeGpxFile = (course: Course): File =>
  new File([courseToGpx(course)], gpxFileName(course), { type: 'application/gpx+xml' });

export const makeRunnableGpxFile = (course: Course, review: RunnableReview, elevation?: CourseElevation | null): File =>
  new File([runnableToGpx(course.name, review, elevation)], runnableFileName(course), { type: 'application/gpx+xml' });

export const makeRunnableTcxFile = (course: Course, review: RunnableReview, elevation?: CourseElevation | null): File =>
  new File([runnableToTcx(course.name, review, elevation)], runnableTcxFileName(course), {
    type: 'application/vnd.garmin.tcx+xml',
  });

export function canShareFile(file: File): boolean {
  if (!navigator.share || !navigator.canShare) return false;
  try {
    return navigator.canShare({ files: [file] });
  } catch (error) {
    console.warn('File-sharing capability check failed:', error);
    return false;
  }
}

export async function sendShareFile(file: File, title: string): Promise<FileMessage | null> {
  try {
    await navigator.share({ files: [file], title });
    return { text: t('fileShare.handoff'), tone: 'info' };
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') return null;
    console.warn('File sharing failed:', error);
    return { text: t('fileShare.failed'), tone: 'error' };
  }
}

export function downloadFile(file: File): void {
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = file.name;
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
