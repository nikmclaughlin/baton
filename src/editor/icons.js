/**
 * WordPress-style 24×24 filled SVG icons for the Studio header and menus.
 *
 * Uses filled paths (`fill="currentColor"`) rather than stroke-only shapes so
 * WordPress's `.components-button svg { fill: currentColor }` CSS renders
 * every icon sharply instead of filling stroke interiors.
 */

export const ChevronRightIcon = (
	<svg
		width="14"
		height="14"
		viewBox="0 0 24 24"
		fill="currentColor"
		aria-hidden="true"
	>
		<path d="M10.6 6L9.4 7l4.6 5-4.6 5 1.2 1 5.4-6z" />
	</svg>
);

export const PlusIcon = (
	<svg
		width="20"
		height="20"
		viewBox="0 0 24 24"
		fill="currentColor"
		aria-hidden="true"
	>
		<path d="M11 12.5V17.5H12.5V12.5H17.5V11H12.5V6H11V11H6V12.5H11Z" />
	</svg>
);

export const BackIcon = (
	<svg
		width="20"
		height="20"
		viewBox="0 0 24 24"
		fill="currentColor"
		aria-hidden="true"
	>
		<path d="M20 11.25H6.81l4.72-4.72-1.06-1.06L3.94 12l6.53 6.53 1.06-1.06-4.72-4.72H20v-1.5Z" />
	</svg>
);

export const UndoIcon = (
	<svg
		width="20"
		height="20"
		viewBox="0 0 24 24"
		fill="currentColor"
		aria-hidden="true"
	>
		<path d="M18.3 11.7c-.6-.6-1.4-.9-2.3-.9H6.7l2.9-3.3-1.1-1-4.5 5L8.5 16l1-1-2.7-2.7H16c.5 0 .9.2 1.3.5 1 1 1 3.4 1 4.5v.3h1.5v-.2c0-1.5 0-4.3-1.5-5.7Z" />
	</svg>
);

export const RedoIcon = (
	<svg
		width="20"
		height="20"
		viewBox="0 0 24 24"
		fill="currentColor"
		aria-hidden="true"
	>
		<path d="M15.6 6.5l-1.1 1 2.9 3.3H8c-.9 0-1.7.3-2.3.9-1.4 1.5-1.4 4.2-1.4 5.6v.2h1.5v-.3c0-1.1 0-3.5 1-4.5.3-.3.7-.5 1.3-.5h9.2L14.5 15l1.1 1.1 4.6-4.6-4.6-5Z" />
	</svg>
);

export const SidebarIcon = (
	<svg
		width="20"
		height="20"
		viewBox="0 0 24 24"
		fill="currentColor"
		aria-hidden="true"
	>
		<path
			fillRule="evenodd"
			clipRule="evenodd"
			d="M18 4H6c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2Zm.5 14c0 .3-.2.5-.5.5h-3.5v-13H18c.3 0 .5.2.5.5v12Zm-5 .5H6c-.3 0-.5-.2-.5-.5V6c0-.3.2-.5.5-.5h7.5v13Z"
		/>
	</svg>
);

export const ExpandIcon = (
	<svg
		width="18"
		height="18"
		viewBox="0 0 24 24"
		fill="currentColor"
		aria-hidden="true"
	>
		<path d="M14 4v1.5h3.44l-4.72 4.72 1.06 1.06 4.72-4.72V10H20V4h-6ZM10.22 12.72 5.5 17.44V14H4v6h6v-1.5H6.56l4.72-4.72-1.06-1.06Z" />
	</svg>
);

export const CompressIcon = (
	<svg
		width="18"
		height="18"
		viewBox="0 0 24 24"
		fill="currentColor"
		aria-hidden="true"
	>
		<path d="M19.78 5.28 15.06 10H18.5v1.5h-6v-6H14v3.44l4.72-4.72 1.06 1.06ZM5.5 14H10v4.5h1.5v-6h-6V14Zm4.22 1.28-4.72 4.72-1.06-1.06 4.72-4.72 1.06 1.06Z" />
	</svg>
);

export const MoreVerticalIcon = (
	<svg
		width="20"
		height="20"
		viewBox="0 0 24 24"
		fill="currentColor"
		aria-hidden="true"
	>
		<path d="M13 19h-2v-2h2v2Zm0-6h-2v-2h2v2Zm0-6h-2V5h2v2Z" />
	</svg>
);

export const CheckIcon = (
	<svg
		width="18"
		height="18"
		viewBox="0 0 24 24"
		fill="currentColor"
		aria-hidden="true"
	>
		<path d="M16.7 7.1 10.4 13.4l-2.6-2.6-1.1 1.1 3.7 3.7 7.4-7.4-1.1-1.1Z" />
	</svg>
);

export const PlayIcon = (
	<svg
		width="15"
		height="15"
		viewBox="0 0 24 24"
		fill="currentColor"
		aria-hidden="true"
	>
		<path d="M7.5 5.5v13l10.5-6.5L7.5 5.5Z" />
	</svg>
);
