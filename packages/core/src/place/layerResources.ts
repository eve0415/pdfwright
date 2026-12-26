import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { LayerFilter } from './layerPlan.ts';
import type { Container } from './resourceCopies.ts';
import type { ResourceHolder } from './unfilteredStreams.ts';

import { copyResources } from './resourceCopies.ts';
import { ResourceObjects } from './resourceObjects.ts';
import { followUnfilteredStreams } from './unfilteredStreams.ts';

/** The resource dictionaries that the streams a plan filtered, and the streams they use that are copied unfiltered, read, each as its copy keeps it. */
export interface LayerResources {
  /** Each resource dictionary read, by identity, with the copy that takes its place: the page's, a form's own and that of a stream copied unfiltered alike. */
  readonly dictionaries: ReadonlyMap<PdfDictionaryEntries, PdfDictionaryEntries>;
  /** The soft-mask groups, tiling patterns and forms copied unfiltered, and the Type 3 fonts held by reference whose glyph procedures are, whose own Resources are a dictionary whose copy differs from it, each with that dictionary, in the order they were reached. A Type 3 font written directly is no holder: the copy of the dictionary it is written in holds a copy of it with the copy of its Resources. */
  readonly holders: ReadonlyArray<ResourceHolder>;
  /** The dictionaries and arrays made anew that the copies hold more than once, such as a graphics state holding a Type 3 font that several names give, or a Font category holding one that several resource dictionaries name: each is to be written once, as an object of its own, or what is written grows with the names. Such a category can hold itself, through the Resources of a font in it. */
  readonly shared: ReadonlySet<Container>;
}

/**
 * Prunes the resource dictionaries that every stream filtered with `filter.plan` reads, `page` being the page's, to the names their kept operations look up, and checks the streams the content uses that are copied unfiltered. Call it once, after the last stream of the page is filtered.
 * A dictionary that a filtered stream reads keeps, of XObject, Font, ExtGState, ColorSpace, Pattern, Shading and Properties, only the entries the operations kept name (7.8.3, Table 33), the names of an inline image's ColorSpace entry included (8.9.7, Table 93), and the default colour spaces DefaultGray, DefaultRGB and DefaultCMYK, which apply without being named (8.6.5.6); a category left empty is left out, and every other key, ProcSet among them, is copied as it is. A renamed Do names a variant, not its source form, so the form's own entry goes unless a kept operation still names it. The names a form without Resources, and a stream copied unfiltered without them, look up count against the page's dictionary, where 7.8.3 and the content interpreter look them up. The Resources of a form whose kept operations name a resource absent from them keep every category whole but Properties, as qpdf's QPDFPageObjectHelper::removeUnreferencedResourcesHelper leaves such a dictionary unpruned, and Properties keeps only the entries the kept operations name, since a property list is reached only by a name that BDC or DP gives (14.6).
 * The streams copied unfiltered are those the kept names reach: the group of a graphics state's soft mask (11.6.5.2, Table 144), a tiling pattern's cell (8.7.3.1, Table 75), the ExtGState of a shading pattern (Table 76), the glyph procedures of a Type 3 font named by Tf or by a graphics state's Font entry (9.6.5, Table 112), and the forms those streams draw. Each is read once with the content reader. One that names a property list of its Properties resources in BDC with the tag OC (8.11.3.2), or draws an XObject that has an OC entry (8.11.3.3), throws UnsupportedFeatureError `optional-content`, since copying it would draw what the selection hides. Otherwise its bytes stay as they are and its own Resources keep every category whole but Properties, which keeps only the entries it names, so that a producer that copied a whole resource dictionary is not refused, whether or not it names a resource absent from them; a dictionary read both as such and by a filtered stream keeps the more of the two.
 * A Type 3 font written directly, in a Font category or in the Font array of a graphics state that the dictionary holds, as itself or as a shading pattern's ExtGState, is written in the copy of that dictionary as a copy of it whose Resources are their copy, the dictionaries and arrays on the way made anew too, each once however many names lead through it, and the category kept whole that holds the entry once however many resource dictionaries name it (7.3.8.1: only streams must be indirect); one whose Resources lead back to the dictionary it is written in, when that copy differs, throws UnsupportedFeatureError `optional-content`, since its copy would have to hold itself. Each copy counts as written directly as the Resources of an object's dictionary, at the second level of arrays and dictionaries, whether or not it or a value in it is written as an object of its own, except in a category that another copy holds too, of which it counts only the values made anew for it, and one that holds such a font must nest, with every value written directly in it, no deeper than the document's maxNesting, so that the placed objects load under it as `loadDocument` reads a parsed value; one that would throws ResourceLimitError `max-nesting` before the copy goes deeper. A glyph procedure is read once for each Resources it is read with, since fonts that share it can name different property lists by one name.
 * The operations and decoded bytes of the streams copied unfiltered count against `filter.budget` as the filtered ones do, and a stream that cannot be decoded throws the ParseError or UnsupportedFeatureError of its decoding.
 */
export const layerResources = (filter: LayerFilter, page: PdfDictionaryEntries | undefined): LayerResources => {
  const { plan, document } = filter;
  const objects = new ResourceObjects(document, plan.nameKeys);
  const reached = followUnfilteredStreams(filter, page, objects);
  const { dictionaries, shared } = copyResources(reached, objects, plan.nameKeys, document.maxNesting);
  return { dictionaries, holders: [...reached.holders.values()].filter(({ resources }) => dictionaries.get(resources) !== resources), shared };
};
