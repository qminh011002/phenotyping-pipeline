// ResultViewer — full page for viewing inference results.
// Renders the RAW uploaded image (from the browser blob URL stored in
// sessionStorage) with client-side bbox overlays drawn from
// result.annotations. The backend-generated overlay PNG is only used
// for the Download button — never displayed.
//
// Annotation editor:
// - Boxes are rendered and edited by OverlayImage (Konva).
// - User-drawn boxes are NOT filtered by confidence threshold.
// - Tools: V select, H hand, D draw, E erase; Escape cancels/deselects.
// - Ctrl/Cmd+Z undo, Ctrl/Cmd+Shift+Z redo, ? shortcut reference.
// - Edits autosave; Reset-to-model clears them with confirmation.

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { Download, ImagePlus } from 'lucide-react';

import { EmptyState } from '@/components/common/EmptyState';
import { Button } from '@/components/ui/button';
import { toast } from 'sonner';

import type {
    AnalysisBatchDetail,
    AnalysisImageDetail,
    BBox,
    DetectionResult,
    Organism,
} from '@/types/api';
import {
    loadBatchDetail,
    loadProcessingFiles,
    loadProcessingConfig,
    loadProcessingResults,
    loadProjectClasses,
    storeBatchDetail,
} from '@/features/upload/lib/processingSession';
import { consumeStartIndex } from '@/features/recorded/lib/openBatchInResults';
import {
    addImagesPath,
    batchPath,
    isBatchPagePath,
    isRecordedListPath,
} from '@/features/recorded/lib/paths';
import { useBackTo } from '@/hooks/useBackTo';
import { previousPath } from '@/lib/navTrail';
import { invalidateAuthedImages } from '@/hooks/useAuthedImage';
import { usePersistentFlag } from '@/hooks/usePersistentFlag';
import {
    completeBatch,
    finishBatch,
    getAnalysesRawUrl,
    getAnalysisDetail,
    getImageDetail,
    putEditedAnnotations,
    resetEditedAnnotations,
} from '@/services/api';
import { cn } from '@/lib/utils';

import { boxesEqual, isLowConfidence, isShown, selectIndices } from '../lib/bboxMath';
import { canRedo, canUndo, editorHistoryReducer } from '../lib/editorHistory';

import type { FilmstripItem } from './Filmstrip';
import type { OverlayImageTool } from './OverlayImage';
import { ResultViewerContent } from './ResultViewerContent';
import { ResultViewerDialogs } from './ResultViewerDialogs';
import { ResultViewerHeader } from './ResultViewerHeader';
import { ShortcutsDialog } from './ShortcutsDialog';
import { LarvaeResultPanel } from '../larvae/LarvaeResultPanel';
import { toastAction } from '@/lib/toasts';

interface ResultViewerProps {
    className?: string;
}

const FILMSTRIP_COLLAPSED_KEY = 'phenotyping.filmstrip.collapsed';

type SaveEditsArgs = {
    imageId?: string;
    boxesToSave?: BBox[];
    force?: boolean;
};

/** Shared empty selection — keeps "nothing selected" referentially stable. */
const NO_SELECTION: number[] = [];

/** Select and Hand — the tools that work on a selection. */
function isBaseTool(tool: OverlayImageTool): boolean {
    return tool === 'drag' || tool === 'pan';
}

/** Selection shortcuts stay in the hand tool; anything else returns to select. */
function keepBaseTool(tool: OverlayImageTool): OverlayImageTool {
    return tool === 'pan' ? 'pan' : 'drag';
}

export function ResultViewer({ className }: ResultViewerProps) {
    const navigate = useNavigate();
    const backTo = useBackTo();
    const queryClient = useQueryClient();
    // Path params: /analyze/results/:batchId/images/:imageId
    // Both segments are optional; the component canonicalizes missing
    // imageId by redirecting to the first image of the batch.
    const { batchId: batchIdFromUrl = null, imageId: imageIdFromUrl = null } = useParams<{
        batchId?: string;
        imageId?: string;
    }>();

    /** Build the canonical results URL for a given batch + image. */
    const buildUrl = useCallback(
        (batchId: string, imageId: string) => `/analyze/results/${batchId}/images/${imageId}`,
        [],
    );

    // Lite batch detail (image metadata only — annotations live in the cache)
    const [batchDetail, setBatchDetail] = useState<AnalysisBatchDetail | null>(null);

    // Per-image annotations cache. Keyed by image UUID. Lazy-fetched as the
    // user navigates so batch open is O(1) regardless of image count.
    const imageDetailCache = useRef<Map<string, AnalysisImageDetail>>(new Map());
    // Reactive bump so derived values re-compute when the cache fills async.
    const [cacheVersion, setCacheVersion] = useState(0);
    const bumpCache = useCallback(() => setCacheVersion((v) => v + 1), []);

    const [rawUrlByName, setRawUrlByName] = useState<Record<string, string>>({});
    const [processingConfig, setProcessingConfig] = useState<Record<string, unknown> | null>(null);
    const [loading, setLoading] = useState(true);
    const [confidenceThreshold, setConfidenceThreshold] = useState<number>(0);

    // ── Editor state (FS-009) ─────────────────────────────────────────────────
    const editMode = true;
    /**
     * Active tool within edit mode.
     * - "drag": the unified Drag tool — click a box to select it (Shift-click
     *   adds / removes), drag empty area to marquee-select several, drag a
     *   selected body to move the whole selection, drag a corner/side handle
     *   to resize a single box, click empty area to deselect. Middle-drag
     *   pans.
     * - "pan": the Hand tool — drag anywhere to pan, click a box to select it
     *   (no marquee, no move / resize).
     * - "draw": rubber-band a new box (middle-drag still pans).
     * - "erase": click a box to delete it; drag to pan.
     */
    const [editorTool, setEditorTool] = useState<OverlayImageTool>('drag');
    // Indices into sessionBoxes of the selected boxes (empty = none).
    const [selection, setSelection] = useState<number[]>(NO_SELECTION);
    // Classes are defined on AnalyzePage and persisted both to the batch row
    // (authoritative) and sessionStorage (used during the live processing
    // round-trip before batchDetail is loaded). Prefer the batch row when
    // present so opening a saved batch from /recorded shows its own classes.
    const [sessionClasses] = useState<string[]>(() => loadProjectClasses());
    const projectClasses =
        batchDetail?.classes && batchDetail.classes.length > 0
            ? batchDetail.classes
            : sessionClasses;
    const defaultClass = projectClasses[0];
    const [history, dispatchHistory] = useReducer(editorHistoryReducer, {
        past: [],
        present: [],
        future: [],
    });
    const [savingEdits, setSavingEdits] = useState(false);
    const [finishing, setFinishing] = useState(false);
    const [resetDialogOpen, setResetDialogOpen] = useState(false);
    const [dirtyNavDialogOpen, setDirtyNavDialogOpen] = useState(false);
    const [quitDialogOpen, setQuitDialogOpen] = useState(false);
    /** Index the user wants to navigate to while dirty */
    const [pendingNavIdx, setPendingNavIdx] = useState<number | null>(null);
    /** Ctrl/Cmd held — temporarily hides the detections to reveal the image. */
    const [ctrlHeld, setCtrlHeld] = useState(false);
    /** Sticky version of the same, driven by the eye toggle in the zoom bar. */
    const [overlayHidden, setOverlayHidden] = useState(false);
    const [shortcutsOpen, setShortcutsOpen] = useState(false);
    const [filmstripCollapsed, setFilmstripCollapsed] = usePersistentFlag(
        FILMSTRIP_COLLAPSED_KEY,
        false,
    );
    const previousImageIdRef = useRef<string | null>(null);

    // ── Mount: load batch detail (URL-driven, with sessionStorage fallback) ──
    useEffect(() => {
        let cancelled = false;

        async function load() {
            const storedConfig = loadProcessingConfig();
            const storedFiles = loadProcessingFiles();
            setProcessingConfig(storedConfig);
            setRawUrlByName(Object.fromEntries(storedFiles.map((f) => [f.name, f.blobUrl])));

            // Path 1: URL has ?batch=<id> → fetch lite detail from DB.
            // This is the canonical path: works on reload, share, new tab,
            // browser back/forward.
            if (batchIdFromUrl) {
                try {
                    const detail = await queryClient.fetchQuery({
                        queryKey: [
                            'analysis-detail',
                            batchIdFromUrl,
                            { includeAnnotations: false },
                        ],
                        queryFn: ({ signal }) =>
                            getAnalysisDetail(batchIdFromUrl, signal, {
                                includeAnnotations: false,
                            }),
                    });
                    if (cancelled) return;
                    setBatchDetail(detail);
                    // Hydrate cache from sessionStorage if the user came straight
                    // from /analyze/processing — annotations are already in RAM,
                    // no need to round-trip the network for them.
                    //
                    // edited_annotations comes from the *stored* batch detail
                    // (populated by openBatchInResults / processing flow).
                    // ``detail.images[i].edited_annotations`` from the network
                    // call is always null here because we requested
                    // includeAnnotations:false. If the stored detail is also
                    // missing, leave the cache entry alone so the lazy fetch
                    // can pull the authoritative value from the backend.
                    const stored = loadProcessingResults();
                    const storedDetail = loadBatchDetail();
                    const storedEditedByName = new Map<string, BBox[] | null | undefined>(
                        (storedDetail?.images ?? []).map((i) => [
                            i.original_filename,
                            i.edited_annotations,
                        ]),
                    );
                    for (const r of stored) {
                        const img = detail.images.find((i) => i.original_filename === r.filename);
                        if (img && !imageDetailCache.current.has(img.id)) {
                            const storedEdited = storedEditedByName.get(r.filename);
                            // ``undefined`` ⇒ no info from sessionStorage; skip caching
                            // so the lazy-fetch effect populates from the backend.
                            if (storedEdited === undefined) continue;
                            imageDetailCache.current.set(img.id, {
                                ...img,
                                annotations: r.result.annotations as unknown as null,
                                edited_annotations: storedEdited,
                            } as AnalysisImageDetail);
                        }
                    }
                    bumpCache();
                    setLoading(false);
                } catch {
                    if (cancelled) return;
                    toast.error('Could not load batch — redirecting home');
                    navigate('/', { replace: true });
                }
                return;
            }

            // Path 2: No URL params — fall back to sessionStorage and upgrade
            // to URL-driven by writing the params (replace, no history entry).
            const stored = loadProcessingResults();
            const storedDetail = loadBatchDetail();
            if (stored.length === 0 || !storedDetail) {
                navigate('/', { replace: true });
                return;
            }
            setBatchDetail(storedDetail as AnalysisBatchDetail);
            for (const r of stored) {
                const img = storedDetail.images.find((i) => i.original_filename === r.filename);
                if (img && !imageDetailCache.current.has(img.id)) {
                    imageDetailCache.current.set(img.id, {
                        ...img,
                        annotations: r.result.annotations as unknown as null,
                        edited_annotations: img.edited_annotations ?? null,
                    } as AnalysisImageDetail);
                }
            }
            bumpCache();
            const startIdx = consumeStartIndex();
            const idx =
                startIdx !== null && startIdx >= 0 && startIdx < storedDetail.images.length
                    ? startIdx
                    : 0;
            const targetId = storedDetail.images[idx]?.id;
            if (targetId) {
                navigate(buildUrl(storedDetail.id, targetId), { replace: true });
            }
            setLoading(false);
        }

        load();
        return () => {
            cancelled = true;
        };
    }, [batchIdFromUrl, buildUrl, bumpCache, navigate, queryClient]);

    // ── Current index derived from URL ──────────────────────────────────────
    const currentIndex = useMemo(() => {
        if (!batchDetail) return 0;
        if (imageIdFromUrl) {
            const i = batchDetail.images.findIndex((img) => img.id === imageIdFromUrl);
            return i >= 0 ? i : 0;
        }
        return 0;
    }, [batchDetail, imageIdFromUrl]);

    // If URL image ID is missing or doesn't match any image in the batch,
    // canonicalize to the first image. Avoids rendering a stale index, and
    // means /analyze/results/<batchId> alone is a valid public URL.
    useEffect(() => {
        if (!batchDetail) return;
        const valid =
            imageIdFromUrl !== null && batchDetail.images.some((img) => img.id === imageIdFromUrl);
        if (!valid && batchDetail.images.length > 0) {
            navigate(buildUrl(batchDetail.id, batchDetail.images[0].id), {
                replace: true,
            });
        }
    }, [batchDetail, imageIdFromUrl, navigate, buildUrl]);

    // ── Image record lookup (lite metadata from batchDetail.images) ─────────
    const currentImageRecord = useMemo(() => {
        if (!batchDetail) return null;
        return batchDetail.images[currentIndex] ?? null;
    }, [batchDetail, currentIndex]);

    // ── Lazy fetch annotations for the current image ────────────────────────
    useEffect(() => {
        if (!batchDetail || !currentImageRecord) return;
        if (imageDetailCache.current.has(currentImageRecord.id)) return;
        let cancelled = false;
        getImageDetail(batchDetail.id, currentImageRecord.id)
            .then((detail) => {
                if (cancelled) return;
                imageDetailCache.current.set(currentImageRecord.id, detail);
                bumpCache();
            })
            .catch(() => {
                if (cancelled) return;
                toast.error('Failed to load image annotations');
            });
        return () => {
            cancelled = true;
        };
    }, [batchDetail, currentImageRecord, bumpCache]);

    // ── Current image's full detail (with annotations), from cache ──────────
    // Reads through cacheVersion so it refreshes when an async fetch completes.
    const currentImageDetail = useMemo<AnalysisImageDetail | null>(() => {
        if (!currentImageRecord) return null;
        return imageDetailCache.current.get(currentImageRecord.id) ?? null;
        // cacheVersion is intentional — drives recompute when cache mutates.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [currentImageRecord, cacheVersion]);

    // ── Synthetic results array (for header / nav / content) ─────────────────
    // Maintains the existing DetectionResult shape so child components don't
    // need refactoring. Annotations come from the cache; empty until fetched.
    const resultCacheRef = useRef<{
        batchId: string | null;
        byImageId: Map<string, DetectionResult>;
        array: DetectionResult[];
    }>({ batchId: null, byImageId: new Map(), array: [] });
    const results = useMemo<DetectionResult[]>(() => {
        if (!batchDetail) {
            resultCacheRef.current = { batchId: null, byImageId: new Map(), array: [] };
            return [];
        }
        if (resultCacheRef.current.batchId !== batchDetail.id) {
            resultCacheRef.current = {
                batchId: batchDetail.id,
                byImageId: new Map(),
                array: [],
            };
        }
        const organism = (batchDetail.organism_type as Organism) ?? 'egg';
        const cache = resultCacheRef.current;
        const seenIds = new Set<string>();
        let changed = cache.array.length !== batchDetail.images.length;
        const nextArray = batchDetail.images.map((img) => {
            const cached = imageDetailCache.current.get(img.id);
            const annotations = (cached?.annotations ?? []) as unknown as BBox[];
            const overlayUrl = img.overlay_path
                ? `/analyses/${batchDetail.id}/images/${img.id}/overlay`
                : '';
            const previous = cache.byImageId.get(img.id);
            seenIds.add(img.id);
            if (
                previous &&
                previous.filename === img.original_filename &&
                previous.organism === organism &&
                previous.count === (img.count ?? 0) &&
                previous.avg_confidence === (img.avg_confidence ?? 0) &&
                previous.elapsed_seconds === (img.elapsed_secs ?? 0) &&
                previous.annotations === annotations &&
                previous.overlay_url === overlayUrl
            ) {
                return previous;
            }
            changed = true;
            const next = {
                filename: img.original_filename,
                organism,
                count: img.count ?? 0,
                avg_confidence: img.avg_confidence ?? 0,
                elapsed_seconds: img.elapsed_secs ?? 0,
                annotations,
                overlay_url: overlayUrl,
            };
            cache.byImageId.set(img.id, next);
            return next;
        });
        for (const imageId of cache.byImageId.keys()) {
            if (!seenIds.has(imageId)) {
                cache.byImageId.delete(imageId);
                changed = true;
            }
        }
        if (!changed) return cache.array;
        cache.array = nextArray;
        return nextArray;
    }, [batchDetail, cacheVersion]);

    const currentResult = results[currentIndex] ?? null;

    // ── Effective boxes (edited vs model) — both come from the lazy cache ───
    const modelBoxes = useMemo(
        () => (currentImageDetail?.annotations as BBox[] | null) ?? [],
        [currentImageDetail],
    );
    const editedBoxes = useMemo(
        () => (currentImageDetail?.edited_annotations as BBox[] | null) ?? null,
        [currentImageDetail],
    );

    /** The "true" baseline — edited if saved, otherwise model. */
    const baselineBoxes = useMemo((): BBox[] => {
        return editedBoxes ?? modelBoxes;
    }, [editedBoxes, modelBoxes]);

    /** History boxes (in-session edits, uncommitted). */
    const sessionBoxes = history.present;

    /** Boxes to render in view mode (filtered). Edit mode renders inside the editor. */
    const viewBoxes = useMemo((): BBox[] => {
        // View mode shows the persisted baseline (edited if saved, otherwise model),
        // with the confidence threshold applied to model-origin boxes only.
        return baselineBoxes.filter(
            (b) => b.origin === 'user' || b.confidence >= confidenceThreshold,
        );
    }, [baselineBoxes, confidenceThreshold]);

    // ── Reset session history when the image's data is loaded ────────────────
    // Gate on currentImageDetail (not currentImageRecord) so the reset fires
    // *after* the lazy cache fills — otherwise we'd reset history to [] before
    // annotations arrive and clobber the baseline as soon as they do.
    const baselineBoxesRef = useRef(baselineBoxes);
    useEffect(() => {
        baselineBoxesRef.current = baselineBoxes;
    }, [baselineBoxes]);
    useEffect(() => {
        const imageId = currentImageDetail?.id ?? null;
        if (previousImageIdRef.current === imageId) return;
        previousImageIdRef.current = imageId;
        setSelection(NO_SELECTION);
        setEditorTool(keepBaseTool);
        dispatchHistory({ type: 'reset', boxes: baselineBoxesRef.current });
    }, [currentImageDetail?.id]);

    // ── isDirty ─────────────────────────────────────────────────────────────
    const isDirty = useMemo(
        () => !boxesEqual(sessionBoxes, baselineBoxes),
        [sessionBoxes, baselineBoxes],
    );

    // ── Navigate with dirty guard ───────────────────────────────────────────
    // URL-driven: navigation pushes a new path (replace mode so Next/Prev
    // doesn't pollute history with one entry per image) — currentIndex is
    // derived from the URL's :imageId segment.
    const navigateToIndex = useCallback(
        (index: number) => {
            if (!batchDetail) return;
            const targetId = batchDetail.images[index]?.id;
            if (!targetId) return;
            navigate(buildUrl(batchDetail.id, targetId), { replace: true });
        },
        [batchDetail, navigate, buildUrl],
    );

    const confirmDirtyNav = useCallback(() => {
        setDirtyNavDialogOpen(false);
        if (pendingNavIdx === null) return;
        navigateToIndex(pendingNavIdx);
        setPendingNavIdx(null);
    }, [pendingNavIdx, navigateToIndex]);

    const cancelDirtyNav = useCallback(() => {
        setDirtyNavDialogOpen(false);
        setPendingNavIdx(null);
    }, []);

    // ── Save edits (debounced + sequence-guarded) ──────────────────────────
    // After a successful PUT, refresh just this image's cache entry — no need
    // to re-fetch the full batch. Per-image cost stays O(1).
    const saveSeqRef = useRef(0);
    const saveAbortRef = useRef<AbortController | null>(null);
    const handleSaveEdits = useCallback(
        async (args: SaveEditsArgs = {}) => {
            if (!batchDetail) return false;
            const batchId = batchDetail.id;
            const imageId = args.imageId ?? currentImageRecord?.id;
            if (!imageId) return false;
            const boxesToSave = args.boxesToSave ?? sessionBoxes;
            const cached = imageDetailCache.current.get(imageId);
            const baseline = (cached?.edited_annotations ??
                cached?.annotations ??
                []) as unknown as BBox[];
            if (!args.force && boxesEqual(boxesToSave, baseline)) return true;
            saveAbortRef.current?.abort();
            const controller = new AbortController();
            saveAbortRef.current = controller;
            const seq = ++saveSeqRef.current;
            setSavingEdits(true);
            try {
                await putEditedAnnotations(batchId, imageId, boxesToSave, controller.signal);
                if (seq !== saveSeqRef.current) return; // newer save in flight
                const updatedImage = await getImageDetail(batchId, imageId, controller.signal);
                if (seq !== saveSeqRef.current) return;
                imageDetailCache.current.set(imageId, updatedImage);
                if (currentImageRecord?.id === imageId) bumpCache();
                // Counts and the rendered overlay changed: views that cached
                // this batch (Records, dashboard) must not show the old ones.
                invalidateAuthedImages(`${imageId}/thumbnail?variant=overlay`);
                void queryClient.invalidateQueries({
                    queryKey: ['analysis-detail', batchId],
                    refetchType: 'none',
                });
                void queryClient.invalidateQueries({
                    queryKey: ['dashboard-overview'],
                    refetchType: 'none',
                });
                return true;
            } catch {
                if (!controller.signal.aborted && seq === saveSeqRef.current) {
                    toast.error('Failed to auto-save edits');
                }
                return false;
            } finally {
                if (seq === saveSeqRef.current) {
                    if (saveAbortRef.current === controller) saveAbortRef.current = null;
                    setSavingEdits(false);
                }
            }
        },
        [batchDetail, currentImageRecord?.id, sessionBoxes, bumpCache, queryClient],
    );

    useEffect(() => {
        if (!editMode || !isDirty) return;
        const imageId = currentImageRecord?.id;
        if (!imageId) return;
        const boxesToSave = sessionBoxes;
        const t = setTimeout(() => {
            void handleSaveEdits({ imageId, boxesToSave, force: true });
        }, 500);
        return () => clearTimeout(t);
    }, [editMode, handleSaveEdits, isDirty, currentImageRecord?.id, sessionBoxes]);

    useEffect(() => {
        return () => {
            saveAbortRef.current?.abort();
            saveSeqRef.current += 1;
            saveAbortRef.current = null;
        };
    }, [currentImageRecord?.id]);

    const handleNavigate = useCallback(
        (index: number) => {
            if (!isDirty) {
                navigateToIndex(index);
                return;
            }
            const imageId = currentImageRecord?.id;
            const boxesToSave = sessionBoxes;
            void handleSaveEdits({ imageId, boxesToSave, force: true }).then((saved) => {
                if (saved) {
                    navigateToIndex(index);
                    return;
                }
                setPendingNavIdx(index);
                setDirtyNavDialogOpen(true);
            });
        },
        [currentImageRecord?.id, handleSaveEdits, isDirty, navigateToIndex, sessionBoxes],
    );

    // ── Reset to model ──────────────────────────────────────────────────────
    // Single-image cache update — same pattern as save edits.
    const handleResetToModel = useCallback(async () => {
        if (!batchDetail || !currentImageRecord) return;
        setResetDialogOpen(false);
        const imageId = currentImageRecord.id;
        try {
            const updatedImage = await toastAction(
                async () => {
                    await resetEditedAnnotations(batchDetail.id, imageId);
                    return getImageDetail(batchDetail.id, imageId);
                },
                {
                    loading: 'Resetting to model output…',
                    success: 'Reset to model output',
                    error: 'Failed to reset',
                },
            );
            imageDetailCache.current.set(imageId, updatedImage);
            bumpCache();
            const newBaseline = (updatedImage.annotations as BBox[] | null) ?? [];
            dispatchHistory({ type: 'reset', boxes: newBaseline });
            setSelection(NO_SELECTION);
        } catch {
            // Reported by toastAction.
        }
    }, [batchDetail, currentImageRecord, bumpCache]);

    // ── Editor changes ──────────────────────────────────────────────────────
    // Called once per finished gesture (drag-end / commit). The editor handles
    // its own transient drag state internally so we don't pollute history.
    const handleEditorCommit = useCallback((newBoxes: BBox[]) => {
        dispatchHistory({ type: 'apply', boxes: newBoxes });
        // Finishing a drawn box returns to drag-select: the new box is
        // auto-selected by OverlayImage, which only surfaces its handles and
        // panel in drag mode. Erase stays armed so several boxes can be
        // removed in a row.
        setEditorTool((tool) => (tool === 'draw' ? 'drag' : tool));
    }, []);

    // ── Ctrl/Cmd-hold → reveal raw image ───────────────────────────────────
    useEffect(() => {
        const update = (e: KeyboardEvent) => setCtrlHeld(e.ctrlKey || e.metaKey);
        const clear = () => setCtrlHeld(false);
        const onVisibilityChange = () => {
            if (document.visibilityState !== 'visible') setCtrlHeld(false);
        };
        window.addEventListener('keydown', update);
        window.addEventListener('keyup', update);
        window.addEventListener('blur', clear);
        document.addEventListener('visibilitychange', onVisibilityChange);
        return () => {
            window.removeEventListener('keydown', update);
            window.removeEventListener('keyup', update);
            window.removeEventListener('blur', clear);
            document.removeEventListener('visibilitychange', onVisibilityChange);
        };
    }, []);

    // ── Keyboard shortcuts ──────────────────────────────────────────────────
    const dialogOpen = resetDialogOpen || dirtyNavDialogOpen || quitDialogOpen || shortcutsOpen;
    useEffect(() => {
        if (!editMode) return;

        function onKeyDown(e: KeyboardEvent) {
            const inputFocused =
                e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;
            if (inputFocused) return;
            // A dialog owns the keyboard while it is open.
            if (dialogOpen) return;

            const platform =
                (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData
                    ?.platform ??
                navigator.platform ??
                '';
            const isMac = platform.toUpperCase().includes('MAC');
            const mod = isMac ? e.metaKey : e.ctrlKey;

            if (e.key === 'Delete' || e.key === 'Backspace') {
                e.preventDefault();
                if (selection.length > 0) {
                    const doomed = new Set(selection);
                    const next = sessionBoxes.filter((_, i) => !doomed.has(i));
                    dispatchHistory({ type: 'apply', boxes: next });
                    setSelection(NO_SELECTION);
                }
                return;
            }

            // Shift turns `key` into "Z", so compare case-insensitively.
            const key = e.key.toLowerCase();

            if (mod && ((e.shiftKey && key === 'z') || key === 'y')) {
                e.preventDefault();
                dispatchHistory({ type: 'redo' });
                setSelection(NO_SELECTION);
                return;
            }

            if (mod && key === 'z') {
                e.preventDefault();
                dispatchHistory({ type: 'undo' });
                setSelection(NO_SELECTION);
                return;
            }

            // Ctrl/Cmd+A — select every box on screen (passes the filter).
            if (mod && !e.shiftKey && !e.altKey && key === 'a') {
                e.preventDefault();
                setEditorTool(keepBaseTool);
                setSelection(selectIndices(sessionBoxes, (b) => isShown(b, confidenceThreshold)));
                return;
            }

            if (e.key === '?') {
                e.preventDefault();
                setShortcutsOpen(true);
                return;
            }

            // Single-letter tool keys — never with a modifier (Ctrl+D, …).
            if (!mod && !e.altKey) {
                if (key === 'd') {
                    e.preventDefault();
                    setEditorTool((t) => (t === 'draw' ? 'drag' : 'draw'));
                    setSelection(NO_SELECTION);
                    return;
                }
                if (key === 'e') {
                    e.preventDefault();
                    setEditorTool((t) => (t === 'erase' ? 'drag' : 'erase'));
                    setSelection(NO_SELECTION);
                    return;
                }
                // L — select every flagged (< 50%) detection on screen, to
                // screen them first.
                if (key === 'l') {
                    e.preventDefault();
                    setEditorTool(keepBaseTool);
                    setSelection(
                        selectIndices(
                            sessionBoxes,
                            (b) => isShown(b, confidenceThreshold) && isLowConfidence(b),
                        ),
                    );
                    return;
                }
                if (key === 'v') {
                    e.preventDefault();
                    setEditorTool('drag');
                    return;
                }
                if (key === 'h') {
                    e.preventDefault();
                    setEditorTool('pan');
                    return;
                }
            }

            if (e.key === 'Escape') {
                e.preventDefault();
                if (!isBaseTool(editorTool)) {
                    setEditorTool('drag');
                } else {
                    setSelection(NO_SELECTION);
                }
                return;
            }

            if (mod && key === 's') {
                e.preventDefault();
                if (isDirty && !savingEdits) handleSaveEdits();
                return;
            }
        }

        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, [
        editMode,
        selection,
        sessionBoxes,
        confidenceThreshold,
        editorTool,
        isDirty,
        savingEdits,
        handleSaveEdits,
        dialogOpen,
    ]);

    // ── Raw image URL ───────────────────────────────────────────────────────
    const rawSrc = useMemo(() => {
        if (!currentResult) return '';
        if (batchDetail) {
            const imageRecord = currentImageRecord;
            if (imageRecord) return getAnalysesRawUrl(batchDetail.id, imageRecord.id);
        }
        return rawUrlByName[currentResult.filename] ?? '';
    }, [currentResult, batchDetail, currentImageRecord, rawUrlByName]);

    // ── StatBoard visible annotations ───────────────────────────────────────
    const visibleAnnotations = useMemo((): BBox[] => {
        const source = editMode ? sessionBoxes : baselineBoxes;
        return source.filter((b) => b.origin === 'user' || b.confidence >= confidenceThreshold);
    }, [editMode, sessionBoxes, baselineBoxes, confidenceThreshold]);

    // ── Undo/redo availability ───────────────────────────────────────────────
    const undoAvailable = canUndo(history);
    const redoAvailable = canRedo(history);

    const handleBack = useCallback(() => {
        setQuitDialogOpen(true);
    }, []);

    // Leaving the viewer closes it: return to the batch page when that is
    // where the operator came from, and never leave the viewer behind in
    // history for the browser's Back button to reopen.
    const leaveToBatch = useCallback(
        (batchId: string) => backTo(batchPath(batchId), (path) => isBatchPagePath(path, batchId)),
        [backTo],
    );

    const handleQuitWithoutSaving = useCallback(() => {
        setQuitDialogOpen(false);
        // Opened from Records → back to that batch; straight after a run the
        // unsaved batch has no page worth returning to, so go home.
        if (batchDetail && isBatchPagePath(previousPath() ?? '', batchDetail.id)) {
            leaveToBatch(batchDetail.id);
        } else {
            navigate('/', { replace: true });
        }
    }, [batchDetail, leaveToBatch, navigate]);

    const handleSaveAndQuit = useCallback(async () => {
        if (!batchDetail) {
            setQuitDialogOpen(false);
            backTo('/recorded', isRecordedListPath);
            return;
        }
        try {
            await toastAction(
                async () => {
                    // Persist any uncommitted annotation edits first.
                    if (isDirty && !savingEdits) {
                        await handleSaveEdits();
                    }
                    // If the batch is still in `processing` (e.g. processingManager
                    // didn't get a chance to call /complete because the operator hit
                    // Back early), promote it to `draft` so it shows up in Records.
                    if (batchDetail.status === 'processing') {
                        const updated = await completeBatch(batchDetail.id);
                        const nextDetail = { ...batchDetail, status: updated.status };
                        setBatchDetail(nextDetail);
                        storeBatchDetail(nextDetail);
                    }
                },
                {
                    loading: 'Saving draft…',
                    success: { title: 'Saved as draft', description: batchDetail.name },
                    error: 'Failed to save draft',
                },
            );
        } catch {
            // Reported by toastAction.
        } finally {
            setQuitDialogOpen(false);
            leaveToBatch(batchDetail.id);
        }
    }, [backTo, batchDetail, handleSaveEdits, isDirty, leaveToBatch, savingEdits]);

    const handleSelectTool = useCallback((tool: OverlayImageTool) => {
        setEditorTool(tool);
        // Draw and erase work on the whole image, not on a selection.
        if (!isBaseTool(tool)) setSelection(NO_SELECTION);
    }, []);

    const handleToggleOverlay = useCallback(() => setOverlayHidden((hidden) => !hidden), []);

    const handleToggleFilmstrip = useCallback(
        () => setFilmstripCollapsed((collapsed) => !collapsed),
        [setFilmstripCollapsed],
    );

    const handleOpenResetDialog = useCallback(() => setResetDialogOpen(true), []);
    const handleShowShortcuts = useCallback(() => setShortcutsOpen(true), []);

    // ── Filmstrip ───────────────────────────────────────────────────────────
    // One tile per image with its count. The current image shows the live
    // count of the edit session; the others use what was last saved. Item
    // objects are reused while unchanged so only the affected tile re-renders.
    const filmstripCacheRef = useRef<Map<string, FilmstripItem>>(new Map());
    const currentDetailId = currentImageDetail?.id ?? null;
    const sessionCount = sessionBoxes.length;
    const filmstripItems = useMemo<FilmstripItem[]>(() => {
        if (!batchDetail) return [];
        const cache = filmstripCacheRef.current;
        return batchDetail.images.map((img) => {
            const count =
                img.id === currentDetailId
                    ? sessionCount
                    : (imageDetailCache.current.get(img.id)?.count ?? img.count ?? null);
            const previous = cache.get(img.id);
            if (
                previous &&
                previous.count === count &&
                previous.filename === img.original_filename
            ) {
                return previous;
            }
            const next: FilmstripItem = {
                imageId: img.id,
                filename: img.original_filename,
                count,
            };
            cache.set(img.id, next);
            return next;
        });
        // cacheVersion drives recompute when the per-image cache mutates.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [batchDetail, cacheVersion, currentDetailId, sessionCount]);

    const handleUndo = useCallback(() => {
        dispatchHistory({ type: 'undo' });
        setSelection(NO_SELECTION);
    }, []);

    const handleRedo = useCallback(() => {
        dispatchHistory({ type: 'redo' });
        setSelection(NO_SELECTION);
    }, []);

    // Add more images to this batch: save what is on screen, then hand over
    // to the upload page in append mode.
    const handleAddImages = useCallback(async () => {
        if (!batchDetail) return;
        if (isDirty) {
            const saved = await handleSaveEdits();
            if (!saved) return;
        }
        navigate(addImagesPath(batchDetail.id, batchDetail.organism_type));
    }, [batchDetail, isDirty, handleSaveEdits, navigate]);

    const handleBackgroundClick = useCallback(() => {
        setSelection(NO_SELECTION);
    }, []);

    const handleFinish = useCallback(async () => {
        if (!batchDetail || finishing) return;
        setFinishing(true);
        try {
            await toastAction(
                async () => {
                    // Always persist any uncommitted edits before exiting, so the
                    // autosave-debounce window can't drop in-flight changes.
                    if (isDirty) {
                        await handleSaveEdits();
                    }
                    // Promote draft → completed only on the first finish. When the
                    // user is editing an already-completed batch (Continue from
                    // /recorded), skip the finish call — the backend would 409.
                    if (batchDetail.status !== 'completed') {
                        const updated = await finishBatch(batchDetail.id);
                        const nextDetail = { ...batchDetail, status: updated.status };
                        setBatchDetail(nextDetail);
                        storeBatchDetail(nextDetail);
                    }
                },
                {
                    loading: 'Saving to Records…',
                    success: { title: 'Saved to Records', description: batchDetail.name },
                    error: 'Failed to save to Records',
                },
            );
            leaveToBatch(batchDetail.id);
        } catch {
            // Reported by toastAction.
        } finally {
            setFinishing(false);
        }
    }, [batchDetail, finishing, handleSaveEdits, isDirty, leaveToBatch]);

    const handleImageDimensions = useCallback(() => {
        // Image dimensions are tracked internally by OverlayImage (Konva).
    }, []);

    // ── Render ──────────────────────────────────────────────────────────────

    if (loading) {
        return (
            <div
                className={cn('flex h-screen items-center justify-center bg-background', className)}
            >
                <div className="flex items-center gap-3 text-muted-foreground">
                    <div className="h-5 w-5 animate-spin rounded-full border-2 border-primary border-t-transparent" />
                    <span>Loading results…</span>
                </div>
            </div>
        );
    }

    // Polygon-based organisms (larvae/pupae) — completely separate flow.
    if (
        batchDetail &&
        (batchDetail.organism_type === 'larvae' || batchDetail.organism_type === 'pupae')
    ) {
        return (
            <LarvaeResultPanel
                organism={batchDetail.organism_type as Organism}
                className={className}
            />
        );
    }

    if (!currentResult) {
        return (
            <div className={cn('flex h-screen flex-col bg-background', className)}>
                <EmptyState
                    icon={Download}
                    title="No results found"
                    description="The session data may have expired. Start a new analysis to see results."
                    actionLabel="Start New Analysis"
                    onAction={() => navigate('/')}
                />
            </div>
        );
    }

    return (
        <div className={cn('flex h-screen flex-col bg-background', className)}>
            <ResultViewerHeader
                batchName={batchDetail?.name ?? null}
                batchStatus={batchDetail?.status}
                organism={batchDetail?.organism_type ?? undefined}
                filename={currentResult.filename}
                currentIndex={currentIndex}
                total={results.length}
                canEdit={Boolean(batchDetail && currentImageRecord)}
                editMode={editMode}
                isDirty={isDirty}
                isSaved={batchDetail?.status === 'completed'}
                finishing={finishing}
                onBack={handleBack}
                onNavigate={handleNavigate}
                onFinish={handleFinish}
                onShowShortcuts={handleShowShortcuts}
                actions={
                    batchDetail ? (
                        <Button
                            variant="outline"
                            size="sm"
                            className="h-8"
                            onClick={() => void handleAddImages()}
                            title="Add more images to this batch and analyse them"
                        >
                            <ImagePlus />
                            <span className="hidden xl:inline">Add images</span>
                        </Button>
                    ) : undefined
                }
            />

            <ResultViewerContent
                organism={(batchDetail?.organism_type as Organism) ?? 'egg'}
                batchId={batchDetail?.id ?? null}
                currentImageRecordId={currentImageRecord?.id ?? null}
                currentIndex={currentIndex}
                currentResult={currentResult}
                confidenceThreshold={confidenceThreshold}
                overlayVisible={!ctrlHeld && !overlayHidden}
                defaultClass={defaultClass}
                editMode={editMode}
                editorTool={editorTool}
                filmstripItems={filmstripItems}
                filmstripCollapsed={filmstripCollapsed}
                modelBoxes={modelBoxes}
                processingConfig={processingConfig}
                redoAvailable={redoAvailable}
                savingEdits={savingEdits}
                savePending={isDirty && !savingEdits}
                selectedIndices={selection}
                sessionBoxes={sessionBoxes}
                rawSrc={rawSrc}
                undoAvailable={undoAvailable}
                viewBoxes={viewBoxes}
                visibleAnnotations={visibleAnnotations}
                onBackgroundClick={
                    editMode && isBaseTool(editorTool) ? handleBackgroundClick : undefined
                }
                onDimensions={handleImageDimensions}
                onSelect={setSelection}
                onCommit={handleEditorCommit}
                onConfidenceChange={setConfidenceThreshold}
                onNavigate={handleNavigate}
                onOpenResetDialog={handleOpenResetDialog}
                onRedo={handleRedo}
                onSelectTool={handleSelectTool}
                onToggleFilmstrip={handleToggleFilmstrip}
                onToggleOverlay={handleToggleOverlay}
                onUndo={handleUndo}
            />

            <ShortcutsDialog open={shortcutsOpen} onOpenChange={setShortcutsOpen} polygon={false} />

            <ResultViewerDialogs
                dirtyNavDialogOpen={dirtyNavDialogOpen}
                quitDialogOpen={quitDialogOpen}
                resetDialogOpen={resetDialogOpen}
                onDirtyNavOpenChange={setDirtyNavDialogOpen}
                onQuitDialogOpenChange={setQuitDialogOpen}
                onResetDialogOpenChange={setResetDialogOpen}
                onKeepEditing={cancelDirtyNav}
                onDiscardEdits={confirmDirtyNav}
                onQuitWithoutSaving={handleQuitWithoutSaving}
                onSaveAndQuit={handleSaveAndQuit}
                onCancelReset={() => setResetDialogOpen(false)}
                onConfirmReset={handleResetToModel}
                saveAndQuitDisabled={savingEdits}
            />
        </div>
    );
}
