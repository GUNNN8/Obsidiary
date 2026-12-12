/**
 * Zero-bundler DeepSeek Harness (dsh) Web Client module for Obsidiary.
 * Registers a native left-sidebar global panel ("Obsidiary") and a full-height
 * main view embedding the same-origin `/obsidiary-panel/` Control Plane served
 * by the host half of `dsh-obsidiary`.
 */
window.__ModuleLoader__.load({
  id: 'dsh-obsidiary',
  factory: function (require) {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    var React = require('react');
    var NS = 'obsidiary';
    var PANEL_ID = 'obsidiary';

    function ObsidiaryPanelIcon(props) {
      var size =
        props && typeof props.size === 'number' && props.size > 0
          ? props.size
          : 18;
      return React.createElement(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        React.createElement('polygon', {
          points: '12 2.5 19.5 8.5 16.5 21.5 7.5 21.5 4.5 8.5',
        }),
        React.createElement('polyline', {
          points: '12 2.5 12 12 19.5 8.5',
        }),
        React.createElement('line', {
          x1: '12',
          y1: '12',
          x2: '7.5',
          y2: '21.5',
        }),
        React.createElement('line', {
          x1: '12',
          y1: '12',
          x2: '4.5',
          y2: '8.5',
        }),
      );
    }

    function ObsidiaryMainPanel() {
      return React.createElement(
        'div',
        {
          'data-obsidiary-panel-host': 'dsh-main',
          style: {
            width: '100%',
            height: '100%',
            minHeight: 0,
            display: 'flex',
            flexDirection: 'column',
            flex: '1 1 auto',
            overflow: 'hidden',
            backgroundColor: 'transparent',
          },
        },
        React.createElement('iframe', {
          src: '/obsidiary-panel/',
          title: 'Obsidiary Control Plane',
          style: {
            width: '100%',
            height: '100%',
            border: 0,
            display: 'block',
            flex: '1 1 auto',
            backgroundColor: 'transparent',
          },
        }),
      );
    }

    function runEffect(ctx, fn, label) {
      if (ctx && typeof ctx.effect === 'function') {
        ctx.effect(fn, label);
      } else {
        fn();
      }
    }

    function apply(ctx) {
      runEffect(
        ctx,
        function () {
          return ctx.locale.register(NS, {
            zh: { panel: 'Obsidiary' },
            en: { panel: 'Obsidiary' },
            ja: { panel: 'Obsidiary' },
            es: { panel: 'Obsidiary' },
            fr: { panel: 'Obsidiary' },
            de: { panel: 'Obsidiary' },
            ru: { panel: 'Obsidiary' },
            pt: { panel: 'Obsidiary' },
          });
        },
        'obsidiary-ui: dictionaries',
      );

      var t = ctx.locale.bind(NS);

      runEffect(
        ctx,
        function () {
          return ctx.slots.inject('sidebar.panellist', function () {
            return ctx.slots.register(
              {
                name: 'sidebar.panellist',
                id: PANEL_ID,
                order: 25,
                locale: NS,
                label: function () {
                  return t('panel');
                },
              },
              ObsidiaryPanelIcon,
            );
          });
        },
        'obsidiary-ui: sidebar',
      );

      runEffect(
        ctx,
        function () {
          return ctx.slots.inject('main', function () {
            return ctx.slots.register(
              {
                name: 'main',
                key: PANEL_ID,
                locale: NS,
              },
              ObsidiaryMainPanel,
            );
          });
        },
        'obsidiary-ui: main',
      );
    }

    exports.name = 'obsidiary-ui';
    exports.inject = ['slots', 'locale'];
    exports.apply = apply;
    return module.exports;
  },
});
