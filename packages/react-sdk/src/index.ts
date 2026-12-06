/**
 * `@eachform/react`: host **frontend** SDK. Renders feature panels for a slot through the host's
 * own components (ADR-0007), talking only to the host's same-origin slot route.
 *
 * Browser-safe: no server-only imports, no runtime URLs or credentials. The components and hooks
 * live in `'use client'` modules, so a Next.js App Router server component can render
 * `<EachformSlot>` (or `<EachformProvider endpoint>` and `<FeatureSlot>`) directly with serializable
 * props; host components come from a `'use client'` module.
 */

import type { ProtocolVersion } from '@eachform/protocol';

import { UI_PROTOCOL_VERSION } from './protocol.ts';

export {
  EACHFORM_REQUEST_HEADER,
  DEFAULT_SLOT_ENDPOINT,
  DEFAULT_SUBMIT_ENDPOINT,
  DEFAULT_PAGE_ENDPOINT,
  DEFAULT_PAGE_SUBMIT_ENDPOINT,
  SlotRequestError,
  SubmitRequestError,
  createBrowserClient,
} from './client.ts';
export type {
  EachformBrowserClient,
  BrowserClientOptions,
  ButtonPressSubmission,
  FetchSlotOptions,
  FormSubmission,
  PageFormSubmission,
  PageRequest,
  SlotRequest,
  SlotRequestErrorCode,
  SubmitOptions,
  SubmitOutcome,
  SubmitProblem,
  SubmitRequestErrorCode,
} from './client.ts';
export {
  DefaultAlert,
  DefaultBadge,
  DefaultBoard,
  DefaultButton,
  DefaultCheckbox,
  DefaultConfirmDialog,
  DefaultDateInput,
  DefaultDateTimeInput,
  DefaultForm,
  DefaultInput,
  DefaultKeyValue,
  DefaultLink,
  DefaultList,
  DefaultListItem,
  DefaultLoading,
  DefaultMoneyInput,
  DefaultPanel,
  DefaultPanelFallback,
  DefaultReferenceSelect,
  DefaultReveal,
  DefaultSelect,
  DefaultColumns,
  DefaultStack,
  DefaultSubmitStatus,
  DefaultSummary,
  DefaultText,
  DefaultTextArea,
  defaultComponents,
} from './components.tsx';
export { SUMMARY_EMPTY, SUMMARY_TRUNCATED_NOTE } from './summary.tsx';
export { BOARD_TEXT } from './board-model.ts';
export { humanizeEnum } from './humanize.ts';
export type {
  AlertProps,
  BadgeProps,
  BoardCardProps,
  BoardColumnProps,
  BoardProps,
  BoardTargetProps,
  ButtonProps,
  CheckboxProps,
  ConfirmDialogProps,
  DateInputProps,
  DateTimeInputProps,
  FieldProps,
  FormProps,
  HostComponents,
  InputProps,
  KeyValueItemProps,
  KeyValueProps,
  LinkProps,
  ListItemProps,
  ListProps,
  MoneyInputProps,
  PanelFallbackProps,
  PanelProps,
  ReferenceSelectProps,
  RevealProps,
  SelectOptionProps,
  SelectProps,
  ColumnsProps,
  StackProps,
  SubmitState,
  SubmitStatusProps,
  SummaryGroupProps,
  SummaryProps,
  SummaryRowProps,
  SummaryTileProps,
  TextAreaProps,
  TextProps,
  ValueKind,
} from './components.tsx';
export type { Scalar, Scope } from './expressions.ts';
export { FeatureSlot } from './feature-slot.tsx';
export type { FeatureSlotProps } from './feature-slot.tsx';
export { EachformProvider } from './provider.tsx';
export { ServerStateProvider, useServerStateChange } from './server-state.tsx';
export type {
  ServerStateChange,
  ServerStateListener,
  ServerStateProviderProps,
} from './server-state.tsx';
export { EachformSlot } from './eachform-slot.tsx';
export { EachformDraftPage, EachformPage } from './eachform-page.tsx';
export type {
  EachformDraftPageProps,
  EachformPageData,
  EachformPageProps,
} from './eachform-page.tsx';
export {
  draftOverride,
  useDraftOverride,
  useDraftMenu,
  useDraftRegion,
  useDraftShown,
} from './draft-override.ts';
export type { DraftOverride, MenuDraft, RegionDraft } from './draft-override.ts';
export { EachformPageRoutes, usePageRoute, usePageRoutes } from './page-routes.tsx';
export type {
  EachformPageRoutesProps,
  LinkContext,
  PageHref,
  PageNavigate,
  PageRoute,
} from './page-routes.tsx';
export { EachformBreadcrumbs, breadcrumbItems } from './breadcrumbs.tsx';
export type { EachformBreadcrumbsProps } from './breadcrumbs.tsx';
export { DefaultBreadcrumbs, DefaultNotice } from './page-components.tsx';
export type { BreadcrumbItem, BreadcrumbsProps, NoticeProps } from './page-props.ts';
export { contextReads, pagePlace } from './page-place.ts';
export type { PagePlace, PlacedPage } from './page-place.ts';
export { menuBases, useMenuBases, useMenuBasis } from './navigation-basis.ts';
export type { MenuBasis } from './navigation-basis.ts';
export { useNavigationMenu } from './navigation-menu.ts';
export type { NavigationMenuView, ResolvedNavigationMenu } from './navigation-menu.ts';
export { arrangeMenu } from '@eachform/protocol/menu';
export type { ArrangedItem, ArrangedLink, MenuCandidate } from '@eachform/protocol/menu';
export type { MenuProfile } from '@eachform/protocol';
export { EachformRegion } from './eachform-region.tsx';
export type { EachformRegionProps } from './eachform-region.tsx';
export {
  checkRegion,
  defaultRegionTree,
  placedBlocks,
  regionLayoutProblems,
} from './validate-region.ts';
export type { RegionCheck, ValidRegion } from './validate-region.ts';
export type { EachformSlotProps } from './eachform-slot.tsx';
export type {
  EachformErrorEvent,
  EachformErrorKind,
  EachformProviderProps,
  PanelErrorDisplay,
} from './provider.tsx';
export { defaultFormatValue } from './render.tsx';
export type { EntityHref, ValueFormatter, ValueSlot } from './render.tsx';
export {
  validatePanel,
  validateSlotResponse,
  validateSubmitProblem,
  validateSubmitResponse,
  validateTree,
} from './validate.ts';
export type {
  ValidSubmitProblem,
  ValidSubmitResponse,
  ValidationCode,
  ValidationFailure,
  ValidationResult,
} from './validate.ts';
export { LIMITS } from './protocol.ts';
export type {
  AggregateValue,
  AlertTone,
  BadgeTone,
  BlockReason,
  BoardNode,
  ButtonNode,
  CheckboxNode,
  Condition,
  CurrentRecord,
  DataSource,
  Expression,
  FeatureRecord,
  FieldError,
  FieldNode,
  FormNode,
  InputNode,
  InputType,
  JsonArray,
  JsonObject,
  JsonValue,
  LinkNode,
  ListNode,
  MeasureValue,
  RecordQuery,
  RecordSource,
  SelectNode,
  SlotPanel,
  SlotResponse,
  SlotResponseEnvelope,
  StackGap,
  SummaryNode,
  TextTone,
  UiNode,
  UiTree,
  ValidPanel,
} from './protocol.ts';

/**
 * Protocol major version this package targets. Typed against `@eachform/protocol` (type-only
 * import, so its Ajv validators never enter the browser bundle).
 */
export const SUPPORTED_PROTOCOL_VERSION: ProtocolVersion = UI_PROTOCOL_VERSION;
