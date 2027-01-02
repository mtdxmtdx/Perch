const paths = {
  expand: "M14 4h6v6m0-6-7 7M10 20H4v-6m0 6 7-7",
  shrink: "M20 4l-7 7m0-6v6h6M4 20l7-7m-6 0h6v6",
  close: "M6 6l12 12M6 18 18 6",
  attach: "M20 11 11 20a6 6 0 0 1-8-8l9-9a4 4 0 0 1 6 6l-9 9a2 2 0 1 1-3-3l9-9",
  mic: "M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0zM5 11a7 7 0 0 0 14 0M12 18v4M9 22h6",
  send: "M3 11 21 3l-7 18-3-8-8-2Zm8 2L21 3",
  stop: "M5 5h14v14H5z",
  copy: "M9 9h11v12H9zM5 16H3V3h12v2",
  settings: "M3 6h9m4 0h5M3 18h4m4 0h10M12 4h4v4h-4zM7 16h4v4H7z",
  tasks: "M3 6l2 2 4-4m3 2h9M3 13l2 2 4-4m3 2h9M4 20h4m4 0h9",
  file: "M5 2h9l5 5v15H5zM13 2v6h6M9 12h6M9 16h4",
  warning: "M12 3 2 21h20zM12 10v4m0 3v.1",
  eye: "M2 12Q12-3 22 12 12 27 2 12Zm13 0a3 3 0 1 1-6 0 3 3 0 1 1 6 0",
  down: "M12 3v17m-7-7 7 7 7-7",
};

export function Icon({ name, size = 17 }: { name: keyof typeof paths; size?: number }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}
