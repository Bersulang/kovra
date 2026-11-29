import { useId } from "react";

export function LogoTile({ size = 32 }: { size?: number }) {
  const uid = useId().replace(/:/g, "");
  return (
    <svg
      viewBox="0 0 512 512"
      width={size}
      height={size}
      className="inline-block shrink-0"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={`${uid}-bg`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#17181D" />
          <stop offset="100%" stopColor="#08090B" />
        </linearGradient>
        <radialGradient id={`${uid}-glow`} cx="58%" cy="44%" r="52%">
          <stop offset="0%" stopColor="#34D399" stopOpacity="0.28" />
          <stop offset="58%" stopColor="#10B981" stopOpacity="0.06" />
          <stop offset="100%" stopColor="#08090B" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={`${uid}-rim`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.22" />
          <stop offset="35%" stopColor="#FFFFFF" stopOpacity="0.04" />
          <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0.01" />
        </linearGradient>
        <linearGradient id={`${uid}-wl`} gradientUnits="userSpaceOnUse" x1="176" y1="408" x2="176" y2="104">
          <stop offset="0%" stopColor="#CBD5E1" />
          <stop offset="50%" stopColor="#F8FAFC" />
          <stop offset="100%" stopColor="#FFFFFF" />
        </linearGradient>
        <linearGradient id={`${uid}-wr`} gradientUnits="userSpaceOnUse" x1="336" y1="266" x2="336" y2="410">
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="60%" stopColor="#E2E8F0" />
          <stop offset="100%" stopColor="#94A3B8" />
        </linearGradient>
        <linearGradient id={`${uid}-em`} gradientUnits="userSpaceOnUse" x1="176" y1="350" x2="336" y2="124">
          <stop offset="0%" stopColor="#059669" />
          <stop offset="48%" stopColor="#34D399" />
          <stop offset="100%" stopColor="#A7F3D0" />
        </linearGradient>
        <clipPath id={`${uid}-clip`}>
          <rect width="512" height="512" rx="112" />
        </clipPath>
      </defs>
      <rect width="512" height="512" rx="112" fill={`url(#${uid}-bg)`} />
      <g clipPath={`url(#${uid}-clip)`}>
        <rect width="512" height="512" fill={`url(#${uid}-glow)`} />
        <path
          d="M 176 382 L 176 314 C 176 238 336 254 336 178 L 336 130"
          fill="none"
          stroke={`url(#${uid}-em)`}
          strokeWidth="60"
          strokeLinecap="round"
        />
        <rect x="146" y="100" width="60" height="312" rx="30" fill={`url(#${uid}-wl)`} />
        <rect x="306" y="268" width="60" height="144" rx="30" fill={`url(#${uid}-wr)`} />
      </g>
      <rect x="1.5" y="1.5" width="509" height="509" rx="110.5" fill="none" stroke={`url(#${uid}-rim)`} strokeWidth="3" />
    </svg>
  );
}
