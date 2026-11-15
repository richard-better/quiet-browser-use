/**
 * Generated UI shared by Runtime, Web and mobile: the Quiet primitives and their component
 * library, the validator for openui-lang programs, Timeline layout, Progress stages, Flight legs, Map places, and the plain-text forms of
 * replies and blocks. Exports what other workspaces use and the input contracts of its functions.
 */
export { openUiFenceLanguage, scanOpenUiFences } from "./reply/fences";
export { chartValueFormat, currencySymbol, type ChartValueFormat } from "./language/chart-values";
export { CHART_SWATCH, chartLayout, type ChartInput } from "./language/chart-layout";
export { programVisibleText, uiTextFallback, type UiFallbackOptions } from "./language/fallback";
export { displayExamples } from "./language/examples";
export { createQuietLibrary, type QuietRenderers } from "./language/library";
export { entityView, type QuietEntityView, type QuietPropsOf } from "./language/primitives";
export {
  maxBatchItems,
  mergeUiSource,
  uiAssistantActionTexts,
  uiBatchTool,
  uiBindings,
  uiQueryTools,
  validateUiProgram,
  type UiProgram,
  type UiVariableValue,
  type ValidateUiProgramOptions,
} from "./language/program";
export {
  chipRows,
  dayNote,
  daySummary,
  foldedHeading,
  formatClock,
  laneLayout,
  layoutEnd,
  maxWeekViewDays,
  proposalsAreTappable,
  sharedWindow,
  timelineDays,
  weekLayout,
  type TimelineDayView,
  type TimelineItemView,
  type TimelineWindow,
} from "./language/timeline";
export {
  maxBarLabels,
  progressView,
  type ProgressLayout,
  type ProgressStageView,
  type ProgressState,
  type ProgressView,
} from "./language/progress";
export {
  flightExtraIcons,
  durationMinutes,
  flightMapLegs,
  flightPriceNote,
  flightView,
  longestSiblingFlightMinutes,
  notVerified,
  siblingFlightsMap,
  stopLabelPlacements,
  type FlightExtraKind,
  type FlightExtraView,
  type FlightLegView,
  type FlightMapLeg,
  type FlightOptionsMap,
  type FlightStopView,
  type FlightTone,
  type FlightView,
  type StopLabelPlacement,
} from "./language/flight";
export {
  gaugeLine,
  gaugeSchema,
  gaugeView,
  listDrawsGauges,
  markView,
  allCardLike,
  brandTileLetterRatio,
  brandTileView,
  hasPhotoSource,
  listReservesPhotoSlot,
  maxWideColumns,
  captionTotal,
  productRowsBelow,
  splitTitleVariant,
  type BrandTileView,
  statusViews,
  usesRichCard,
  type GaugeView,
  type MarkView,
  type StatusIcon,
  type StatusTone,
  type StatusView,
} from "./language/entity-design";
export {
  maxScaleMarks,
  safeColor,
  scaleLine,
  scaleView,
  swatchViews,
  type ScaleMarkTone,
  type ScaleMarkView,
  type ScaleView,
  type SwatchView,
} from "./language/scale";
export {
  mapCamera,
  mapLines,
  mapPlaceLine,
  mapTileSize,
  mapView,
  maxMapPlaces,
  type MapBounds,
  type MapCamera,
  type MapPlaceTone,
  type MapPlaceView,
  type MapView,
} from "./language/map";
export { splitSourceProse } from "./language/prose";
export { maxTrailingCaptionLength, trailingText, type TrailingText } from "./reply/details";
export {
  markdownPlainText,
  replyPreviewText,
  replyTextFallback,
  uiUnavailableText,
  type UiReplyBlock,
} from "./reply/plain-text";
