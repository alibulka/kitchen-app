(function (global) {
  var tooltipSequence = 0;

  function ProcessTooltip(props) {
    var text = props && props.text;
    var providedId = props && props.id;
    var react = global.React;
    var useState = react.useState;
    var useRef = react.useRef;
    var useEffect = react.useEffect;
    var useLayoutEffect = react.useLayoutEffect || react.useEffect;
    var triggerRef = useRef(null);
    var tooltipRef = useRef(null);
    var pinnedRef = useRef(false);
    var hoveredRef = useRef(false);
    var focusedRef = useRef(false);
    var suppressFocusRef = useRef(false);
    var closeTimerRef = useRef(null);
    var [open, setOpen] = useState(false);
    var [placement, setPlacement] = useState(null);
    var [tooltipId] = useState(function () {
      tooltipSequence += 1;
      var safeId = providedId == null ? '' : String(providedId).replace(/[^a-zA-Z0-9_-]/g, '-');
      return 'process-tooltip-' + safeId + '-' + tooltipSequence;
    });

    useLayoutEffect(function () {
      if (!open || !triggerRef.current || !tooltipRef.current || !global.document) return;

      var updatePlacement = function () {
        var triggerRect = triggerRef.current.getBoundingClientRect();
        var tipRect = tooltipRef.current.getBoundingClientRect();
        var viewportWidth = global.document.documentElement.clientWidth;
        var viewportHeight = global.document.documentElement.clientHeight;
        var gutter = 12;
        var maxWidth = Math.max(180, viewportWidth - gutter * 2);
        var width = Math.min(Math.max(tipRect.width, 280), maxWidth);
        var left = Math.min(
          Math.max(gutter, triggerRect.left + triggerRect.width / 2 - width / 2),
          viewportWidth - width - gutter
        );
        var spaceBelow = viewportHeight - triggerRect.bottom - gutter;
        var spaceAbove = triggerRect.top - gutter;
        var placeAbove = spaceBelow < Math.min(tipRect.height, 180) && spaceAbove > spaceBelow;
        var top = placeAbove
          ? Math.max(gutter, triggerRect.top - Math.min(tipRect.height, viewportHeight - gutter * 2) - 8)
          : Math.min(triggerRect.bottom + 8, viewportHeight - gutter);

        setPlacement({
          left: left,
          top: top,
          width: width,
          maxHeight: Math.max(80, (placeAbove ? spaceAbove : spaceBelow) - 8),
          placeAbove: placeAbove
        });
      };

      updatePlacement();
      global.addEventListener('resize', updatePlacement);
      global.addEventListener('scroll', updatePlacement, true);
      return function () {
        global.removeEventListener('resize', updatePlacement);
        global.removeEventListener('scroll', updatePlacement, true);
      };
    }, [open, text]);

    useEffect(function () {
      if (!open) return;

      var onDocumentPointerDown = function (event) {
        var trigger = triggerRef.current;
        var tooltip = tooltipRef.current;
        if ((trigger && trigger.contains(event.target)) || (tooltip && tooltip.contains(event.target))) return;
        pinnedRef.current = false;
        hoveredRef.current = false;
        focusedRef.current = false;
        setOpen(false);
      };
      var onKeyDown = function (event) {
        if (event.key !== 'Escape') return;
        pinnedRef.current = false;
        hoveredRef.current = false;
        focusedRef.current = false;
        setOpen(false);
        if (triggerRef.current) {
          suppressFocusRef.current = true;
          triggerRef.current.focus();
          suppressFocusRef.current = false;
        }
      };

      global.document.addEventListener('pointerdown', onDocumentPointerDown, true);
      global.document.addEventListener('keydown', onKeyDown);
      return function () {
        global.document.removeEventListener('pointerdown', onDocumentPointerDown, true);
        global.document.removeEventListener('keydown', onKeyDown);
      };
    }, [open]);

    if (!text || !global.document || !global.ReactDOM || !global.ReactDOM.createPortal) return null;

    var stopEvent = function (event) {
      event.stopPropagation();
    };
    var maybeClose = function () {
      global.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = global.setTimeout(function () {
        if (!pinnedRef.current && !hoveredRef.current && !focusedRef.current) setOpen(false);
      }, 160);
    };

    var button = e('button', {
      ref: triggerRef,
      type: 'button',
      'aria-label': 'Технологический процесс',
      'aria-haspopup': 'true',
      'aria-expanded': open,
      'aria-describedby': open ? tooltipId : undefined,
      onPointerDown: stopEvent,
      onClick: function (event) {
        event.stopPropagation();
        if (pinnedRef.current) {
          pinnedRef.current = false;
          setOpen(false);
        } else {
          pinnedRef.current = true;
          setOpen(true);
        }
      },
      onPointerEnter: function (event) {
        if (event.pointerType === 'mouse') {
          hoveredRef.current = true;
          setOpen(true);
        }
      },
      onPointerLeave: function (event) {
        if (event.pointerType === 'mouse') {
          hoveredRef.current = false;
          maybeClose();
        }
      },
      onFocus: function () {
        if (suppressFocusRef.current) return;
        focusedRef.current = true;
        setOpen(true);
      },
      onBlur: function () {
        focusedRef.current = false;
        maybeClose();
      },
      style: {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 5,
        minHeight: 32,
        padding: '5px 8px',
        border: '1px solid #facc15',
        borderRadius: 7,
        background: '#fef3c7',
        color: '#854d0e',
        fontFamily: 'inherit',
        fontSize: 12,
        fontWeight: 600,
        lineHeight: 1.2,
        cursor: 'pointer',
        touchAction: 'manipulation',
        flexShrink: 0,
        WebkitTapHighlightColor: 'transparent'
      }
    },
      e('span', { 'aria-hidden': 'true', style: {
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        width: 18, height: 18, borderRadius: '50%', flexShrink: 0,
        background: '#854d0e', color: '#ffffff',
        fontSize: 13, fontWeight: 700, lineHeight: 1
      } }, 'i'),
      e('span', null, 'Описание')
    );

    var tooltip = open && e('div', {
      ref: tooltipRef,
      id: tooltipId,
      role: 'tooltip',
      onPointerDown: stopEvent,
      onPointerEnter: function (event) {
        if (event.pointerType === 'mouse') hoveredRef.current = true;
      },
      onPointerLeave: function (event) {
        if (event.pointerType === 'mouse') {
          hoveredRef.current = false;
          maybeClose();
        }
      },
      style: Object.assign({
        position: 'fixed',
        zIndex: 10000,
        boxSizing: 'border-box',
        padding: '12px 14px',
        border: '1px solid #facc15',
        borderRadius: 9,
        background: '#fef3c7',
        color: '#713f12',
        boxShadow: '0 8px 26px rgba(133, 77, 14, 0.22)',
        fontFamily: 'inherit',
        fontSize: 14,
        fontWeight: 500,
        lineHeight: 1.55,
        whiteSpace: 'pre-wrap',
        overflowWrap: 'anywhere',
        overflowY: 'auto',
        overscrollBehavior: 'contain',
        WebkitOverflowScrolling: 'touch',
        pointerEvents: 'auto'
      }, placement ? {
        left: placement.left,
        top: placement.top,
        width: placement.width,
        maxHeight: placement.maxHeight
      } : {
        left: 12,
        top: 12,
        width: 'min(320px, calc(100vw - 24px))',
        maxHeight: 'calc(100vh - 24px)'
      })
    }, text);

    return e(react.Fragment, null,
      button,
      open && global.ReactDOM.createPortal(tooltip, global.document.body)
    );
  }

  global.ProcessTooltip = ProcessTooltip;
})(typeof window !== 'undefined' ? window : globalThis);
