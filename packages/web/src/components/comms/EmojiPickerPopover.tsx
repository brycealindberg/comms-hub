import { useState, type ReactElement } from "react";
import { SmilePlus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverTrigger, PopoverTitle, PopoverContent } from "@/components/ui/popover";

export const QUICK_REACT_EMOJIS = ["👍", "❤️", "😂", "🔥", "🎉", "✅", "👀", "🙏"] as const;
const groups = {
  Smileys:
    "😀 grin|😃 happy|😄 smile|😁 beam|😂 laugh tears|🤣 rolling laugh|🥲 grateful|😊 blush|😇 angel|😉 wink|😍 love|🥰 hearts|😘 kiss|😎 cool|🤔 thinking|🫡 salute|😅 sweat|😬 awkward|😭 cry|😢 sad|😮 surprise|😴 sleep|😡 angry|🤯 mind blown|🥳 party|🤩 star eyes",
  Gestures:
    "👍 thumbs up like|👎 thumbs down|👏 clap|🙌 celebrate|🤝 handshake|👋 wave hello|✌️ peace|🤞 fingers crossed|🙏 thanks pray|👌 ok|🤌 pinch|💪 strong|👊 fist bump|🫶 heart hands|✋ stop|👉 right|👈 left|👇 down|☝️ up|👀 eyes|🤷 shrug|🤦 facepalm",
  "Work & Status":
    "✅ check done|✔️ check mark|❌ cross no|⚠️ warning|🚧 construction|⏳ waiting|🔄 sync|🚀 rocket launch|📅 calendar|💰 money|💸 cash|📈 growth|📉 decline|📊 chart|📌 pin|📝 note|📋 clipboard|💻 laptop|📞 call|📧 email|💡 idea|🎯 target|🔍 search|🛠️ tools|🐛 bug|🔒 lock|🚨 urgent",
  "Objects & Symbols":
    "❤️ red heart|💛 yellow heart|💚 green heart|💙 blue heart|💜 purple heart|💔 broken heart|🔥 fire|🎉 party celebrate|✨ sparkle|⭐ star|💯 hundred|🏆 trophy|🎁 gift|🎂 cake|☕ coffee|🍕 pizza|🌍 earth|🌞 sun|🌙 moon|⚡ lightning|💬 chat|❓ question|❗ exclamation|🔗 link|📎 attachment|📷 camera|🎵 music",
};
const entries = Object.entries(groups).flatMap(([group, list]) =>
  list.split("|").map((item) => {
    const [emoji, ...words] = item.split(" ");
    return { group, emoji: emoji!, label: words.join(" ") };
  }),
);
const quick = QUICK_REACT_EMOJIS.map((symbol) => entries.find((e) => e.emoji === symbol)!);
export function EmojiPickerPopover({
  onSelect,
  trigger,
  align = "start",
  title = "Choose emoji",
}: {
  onSelect: (emoji: string) => void;
  trigger?: ReactElement;
  align?: "start" | "end" | "center";
  title?: string;
}) {
  const [open, setOpen] = useState(false);
  const [category, setCategory] = useState("Quick");
  const [query, setQuery] = useState("");
  const term = query.trim().toLowerCase();
  const items = term
    ? entries.filter((e) => e.label.includes(term) || e.emoji.includes(term))
    : category === "Quick"
      ? quick
      : entries.filter((e) => e.group === category);
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setQuery("");
      }}
    >
      <PopoverTrigger
        render={
          trigger ?? (
            <Button variant="ghost" size="icon" aria-label={title}>
              <SmilePlus />
            </Button>
          )
        }
      />
      <PopoverContent
        align={align}
        className="max-h-[min(26rem,75dvh)] max-w-[calc(100vw-2rem)] overflow-auto"
      >
        <PopoverTitle>{title}</PopoverTitle>
        <Input
          aria-label="Search emoji"
          placeholder="Search emoji"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <div className="flex flex-wrap gap-1">
          {["Quick", ...Object.keys(groups)].map((name) => (
            <Button
              key={name}
              className="px-2 text-xs"
              variant={!term && category === name ? "secondary" : "ghost"}
              aria-pressed={!term && category === name}
              onClick={() => {
                setCategory(name);
                setQuery("");
              }}
            >
              {name}
            </Button>
          ))}
        </div>
        <div className="flex flex-wrap">
          {items.map(({ emoji, label }) => (
            <Button
              key={emoji}
              aria-label={label}
              title={label}
              className="size-8 text-lg"
              size="icon"
              variant="ghost"
              onClick={() => {
                setOpen(false);
                setQuery("");
                onSelect(emoji);
              }}
            >
              {emoji}
            </Button>
          ))}
          {!items.length && <p className="text-muted-foreground">No matching emoji</p>}
        </div>
      </PopoverContent>
    </Popover>
  );
}
