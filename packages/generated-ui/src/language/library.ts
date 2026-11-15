import { createLibrary, defineComponent, type Library } from "@openuidev/lang-core";
import { quietPrimitives, type QuietPrimitiveName } from "./primitives";

export const quietLibraryId = "quiet-ui-v9";
export const quietLibraryRoot = "Stack";

/** The primitives added in quiet-ui-v3. Hosts that have no renderer for them yet may omit them. */
type QuietV2PrimitiveName = "Card" | "Source" | "Tag";

/** One renderer per primitive. `C` is the host framework's component type. */
export type QuietRenderers<C> = {
  readonly [Name in Exclude<QuietPrimitiveName, QuietV2PrimitiveName>]: C;
} & { readonly [Name in QuietV2PrimitiveName]?: C };

/**
 * Builds the library an application renders with. Share the schemas, not one instance: each app
 * calls this with its own components (React DOM on the web, React Native on iOS).
 */
export function createQuietLibrary<C>(renderers: QuietRenderers<C>): Library<C> {
  return createLibrary<C>({
    id: quietLibraryId,
    root: quietLibraryRoot,
    components: quietPrimitives.flatMap((primitive) => {
      const component = renderers[primitive.name];
      return component === undefined
        ? []
        : [
            defineComponent({
              name: primitive.name,
              description: primitive.description,
              props: primitive.props,
              component,
            }),
          ];
    }),
  });
}

/** The library the runtime parses and validates with. Its components render nothing. */
let schemaLibrary: Library<null> | undefined;
export function getQuietSchemaLibrary(): Library<null> {
  return (schemaLibrary ??= createQuietLibrary<null>({
    Stack: null,
    Text: null,
    List: null,
    Table: null,
    Input: null,
    Button: null,
    Image: null,
    Chart: null,
    Entity: null,
    Card: null,
    Source: null,
    Tag: null,
    Timeline: null,
    Progress: null,
    Flight: null,
    Link: null,
    Scale: null,
    Map: null,
  }));
}
