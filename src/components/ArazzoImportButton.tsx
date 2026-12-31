import { Rows } from 'lucide-react';

export const ArazzoImportButton = ({ onClick }: { onClick: () => void }) => (
  <button
    className="flex items-center bg-accent cursor-pointer px-2 py-0.5 text-comment hover:text-text rounded-sm text-sm gap-2 shadow-md hover:shadow-lg"
    onClick={onClick}
  >
    <Rows size={14} /> <span>Import Workflow</span>
  </button>
);
