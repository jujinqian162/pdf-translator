export interface SourceRect {
	left: number;
	top: number;
	width: number;
	height: number;
}

export type BlockKind = 'heading' | 'paragraph' | 'list-item' | 'display-math';

export interface SourceSegment {
	id: string;
	blockId: string;
	pageNumber: number;
	text: string;
	rects: SourceRect[];
}

export interface SourceBlock {
	id: string;
	pageNumber: number;
	kind: BlockKind;
	segments: SourceSegment[];
}

export interface ParsedPage {
	pageNumber: number;
	width: number;
	height: number;
	blocks: SourceBlock[];
	segments: SourceSegment[];
}

export interface TranslationSegment {
	sourceSegmentIds: string[];
	translation: string;
}

export interface TranslationBlock {
	sourceBlockIds: string[];
	kind: BlockKind;
	segments: TranslationSegment[];
}

export interface TranslationIssue {
	anchorBlockId?: string;
	message: string;
	rawTranslation?: string;
}

export interface TranslationDocument {
	blocks: TranslationBlock[];
	issues?: TranslationIssue[];
}
