/** Only what the live map can show, so nothing here waits for a match. */
export function LiveKey() {
  return (
    <section className="map-key" aria-label="Map key">
      <ul>
        <li>
          <div>
            <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
              <circle cx="10" cy="10" r="6.5" fill="var(--tomato)" />
              <circle cx="10" cy="10" r="2.5" fill="var(--text)" />
            </svg>
            <span>Rider, last confirmed position</span>
          </div>
        </li>
        <li>
          <div>
            <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
              <rect
                x="3"
                y="3"
                width="14"
                height="14"
                rx="4"
                fill="var(--pickup)"
              />
            </svg>
            <span>Restaurant</span>
          </div>
        </li>
        <li>
          <div>
            <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
              <circle cx="10" cy="10" r="7" fill="var(--delivery)" />
            </svg>
            <span>Customer</span>
          </div>
        </li>
      </ul>
      <p>Lines connect places directly. They are not roads.</p>
    </section>
  );
}
