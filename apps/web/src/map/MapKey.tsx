import type { ReactNode } from 'react';
import type { Layers } from './scene.ts';

type Props = { layers: Layers; onChange: (layers: Layers) => void };

const rows: { name: string; symbol: ReactNode; layer?: keyof Layers }[] = [
  {
    name: 'Rider with an order',
    symbol: (
      <>
        <path
          d="M10 .8c1 1.700 6.500 4 6.500 9.700a6.500 6.500 0 0 1-13 0C3.500 4.800 9 2.500 10 .8Z"
          fill="var(--tomato)"
        />
        <circle cx="10" cy="10.500" r="2.500" fill="var(--text)" />
      </>
    ),
  },
  {
    name: 'Idle rider',
    layer: 'idleRiders',
    symbol: (
      <>
        <circle
          cx="10"
          cy="10"
          r="5"
          fill="var(--panel)"
          stroke="var(--text-2)"
          strokeWidth="1.600"
        />
        <circle cx="10" cy="10" r="1.700" fill="var(--text-2)" />
      </>
    ),
  },
  {
    name: 'Restaurant',
    layer: 'restaurants',
    symbol: (
      <rect
        x="3"
        y="3"
        width="14"
        height="14"
        rx="4"
        fill="var(--panel)"
        stroke="var(--pickup)"
        strokeWidth="1.600"
      />
    ),
  },
  {
    name: 'Orders waiting there',
    symbol: (
      <>
        <circle cx="10" cy="10" r="7.500" fill="var(--pickup)" />
        <text
          x="10"
          y="13.800"
          textAnchor="middle"
          fontSize="10.500"
          fontWeight="600"
          fill="var(--canvas)"
        >
          3
        </text>
      </>
    ),
  },
  {
    name: 'Riders on one spot',
    symbol: (
      <>
        <circle cx="10" cy="10" r="8" fill="var(--tomato)" />
        <text
          x="10"
          y="13.800"
          textAnchor="middle"
          fontSize="10.500"
          fontWeight="600"
          fill="var(--canvas)"
        >
          4
        </text>
      </>
    ),
  },
  {
    name: 'Customer',
    layer: 'destinations',
    symbol: (
      <circle
        cx="10"
        cy="10"
        r="4.200"
        fill="var(--canvas)"
        stroke="var(--delivery)"
        strokeWidth="2"
      />
    ),
  },
  {
    name: 'Shared delivery',
    layer: 'sharedRoutes',
    symbol: (
      <path
        d="M2 15 8 6l5 7 5-9"
        fill="none"
        stroke="var(--delivery)"
        strokeWidth="1.800"
        strokeLinecap="round"
        strokeDasharray=".5 3"
      />
    ),
  },
];

/** Explains every symbol and switches the ones that can be hidden. */
export function MapKey({ layers, onChange }: Props) {
  return (
    <section className="map-key" aria-label="Map key">
      <ul>
        {rows.map(({ name, symbol, layer }) => {
          const content = (
            <>
              <svg
                width="20"
                height="20"
                viewBox="0 0 20 20"
                aria-hidden="true"
              >
                {symbol}
              </svg>
              <span>{name}</span>
            </>
          );
          return (
            <li key={name}>
              {layer ? (
                <label>
                  {content}
                  <input
                    type="checkbox"
                    role="switch"
                    checked={layers[layer]}
                    onChange={({ target }) =>
                      onChange({ ...layers, [layer]: target.checked })
                    }
                  />
                </label>
              ) : (
                <div>{content}</div>
              )}
            </li>
          );
        })}
      </ul>
      <p>Lines connect stops directly. They are not roads.</p>
    </section>
  );
}
